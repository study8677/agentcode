import { Prisma, ReviewAttemptStatus } from "@prisma/client";
import { z } from "zod";

import { getDb } from "../db";

import { assertAttemptId } from "./attempts";
import { ReviewDataError } from "./errors";
import { retryReviewWrite } from "./transaction";

export const ADJUDICATION_RESULTS = ["hit", "partial", "miss"] as const;
export type AdjudicationResult = typeof ADJUDICATION_RESULTS[number];

const verdict = z.enum(ADJUDICATION_RESULTS);
const identifier = z.string().min(1).max(128);
const adjudicationSchema = z.strictObject({
  mergeDecision: verdict,
  items: z.array(z.strictObject({
    rubricItemId: identifier,
    core: verdict,
    impact: verdict,
    testQuality: verdict,
    fixOrRationale: verdict
  })).min(1).max(100).refine((items) => new Set(items.map((item) => item.rubricItemId)).size === items.length),
  falsePositives: z.array(z.strictObject({
    ruleId: identifier,
    confirmed: z.boolean()
  })).max(100).refine((rules) => new Set(rules.map((rule) => rule.ruleId)).size === rules.length),
  contradictionConfirmed: z.boolean(),
  feedback: z.string().max(10_000).trim().min(1),
  overrideReason: z.string().max(4_000).trim().min(1)
});

export type AdjudicationInput = z.infer<typeof adjudicationSchema>;
export type RubricAdjudication = AdjudicationInput["items"][number];

function parseAdjudication(value: unknown) {
  const result = adjudicationSchema.safeParse(value);
  if (!result.success) {
    throw new ReviewDataError(
      "INVALID_ADJUDICATION", "Valid rubric verdicts, feedback and an audit reason are required.", 422
    );
  }
  return result.data;
}

function factor(result: AdjudicationResult) {
  return result === "hit" ? 1 : result === "partial" ? 0.5 : 0;
}

function average(items: RubricAdjudication[], key: keyof Omit<RubricAdjudication, "rubricItemId">) {
  if (items.length === 0) {
    return 0;
  }

  return items.reduce((sum, item) => sum + factor(item[key]), 0) / items.length;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function rubricItems(snapshot: unknown) {
  const root = record(snapshot);
  const reveal = record(root?.reveal) ?? root;
  const candidates = Array.isArray(reveal?.requiredFindings)
    ? reveal.requiredFindings
    : Array.isArray(reveal?.rubricItems)
      ? reveal.rubricItems.filter((item) => record(item)?.required !== false)
      : [];

  return candidates.map((candidate) => {
    const item = record(candidate);
    if (typeof item?.id !== "string") {
      throw new ReviewDataError("INVALID_SNAPSHOT", "The stored rubric is invalid.", 422);
    }
    return { id: item.id, label: typeof item.summary === "string" ? item.summary : item.id };
  });
}

export function falsePositiveRules(snapshot: unknown) {
  const root = record(snapshot);
  const reveal = record(root?.reveal) ?? root;
  const candidates = Array.isArray(reveal?.disallowedConclusions)
    ? reveal.disallowedConclusions
    : Array.isArray(reveal?.falsePositiveRules)
      ? reveal.falsePositiveRules
      : [];

  return candidates.map((candidate, index) => {
    const item = record(candidate);
    if (typeof candidate === "string") return { id: `legacy-disallowed-${index + 1}`, label: candidate };
    if (typeof item?.id !== "string") {
      throw new ReviewDataError("INVALID_SNAPSHOT", "The stored false-positive rule is invalid.", 422);
    }
    const label = [item.description, item.title, item.summary].find((text): text is string => typeof text === "string");
    return { id: item.id, label: label ?? item.id };
  });
}

export function calculateAdjudicationScore(input: AdjudicationInput) {
  return score(parseAdjudication(input));
}

function score(input: AdjudicationInput) {
  const dimensions = {
    mergeDecision: Math.round(30 * factor(input.mergeDecision)),
    core: Math.round(30 * average(input.items, "core")),
    impact: Math.round(15 * average(input.items, "impact")),
    testQuality: Math.round(10 * average(input.items, "testQuality")),
    fixOrRationale: Math.round(15 * average(input.items, "fixOrRationale"))
  };
  const falsePositiveCount = input.falsePositives.filter((item) => item.confirmed).length;
  const falsePositivePenalty = Math.min(20, falsePositiveCount * 10);
  const contradictionPenalty = input.contradictionConfirmed ? 15 : 0;
  let score = Object.values(dimensions).reduce((sum, value) => sum + value, 0)
    - falsePositivePenalty
    - contradictionPenalty;

  if (input.mergeDecision === "miss" || input.contradictionConfirmed) {
    score = Math.min(score, 60);
  }

  if (input.items.every((item) => item.core === "miss")) {
    score = Math.min(score, 50);
  }

  return {
    score: Math.max(0, score),
    dimensions,
    penalties: {
      falsePositive: falsePositivePenalty,
      contradiction: contradictionPenalty
    }
  };
}

export async function adjudicateReviewAttempt(attemptId: string, reviewerGithubId: string, value: unknown) {
  assertAttemptId(attemptId);
  const input = parseAdjudication(value);
  const calculated = score(input);
  const db = getDb();

  return retryReviewWrite(() => db.$transaction(async (tx) => {
    const attempt = await tx.reviewAttempt.findUnique({
      where: { id: attemptId },
      select: { status: true, answerSnapshot: true, adjudication: { select: { id: true } } }
    });

    if (!attempt) {
      throw new ReviewDataError("ATTEMPT_NOT_FOUND", "Review attempt not found.", 404);
    }

    if (attempt.adjudication || attempt.status === ReviewAttemptStatus.ADJUDICATED) {
      throw new ReviewDataError("ALREADY_ADJUDICATED", "This attempt already has a final adjudication.", 409);
    }

    const required = rubricItems(attempt.answerSnapshot);
    const expected = new Set(required.map((item) => item.id));
    if (required.length !== input.items.length || input.items.some(({ rubricItemId }) => !expected.has(rubricItemId))) {
      throw new ReviewDataError(
        "INCOMPLETE_ADJUDICATION", "Every required rubric item must be adjudicated exactly once.", 422
      );
    }

    const allowed = new Set(falsePositiveRules(attempt.answerSnapshot).map((rule) => rule.id));
    if (input.falsePositives.some(({ ruleId }) => !allowed.has(ruleId))) {
      throw new ReviewDataError("INVALID_ADJUDICATION", "Unknown false-positive rule.", 422);
    }

    const adjudication = await tx.reviewAdjudication.create({
      data: {
        attemptId,
        reviewerGithubId,
        itemResults: {
          mergeDecision: input.mergeDecision,
          items: input.items,
          contradictionConfirmed: input.contradictionConfirmed,
          dimensions: calculated.dimensions,
          penalties: calculated.penalties
        },
        falsePositiveResults: input.falsePositives,
        finalScore: calculated.score,
        feedback: input.feedback,
        overrideReason: input.overrideReason
      }
    });

    await tx.reviewAttempt.update({
      where: { id: attemptId },
      data: { status: ReviewAttemptStatus.ADJUDICATED }
    });

    return adjudication;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}
