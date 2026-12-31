import { Prisma, ReviewAttemptStatus } from "@prisma/client";

import { getDb } from "@/lib/db";

import { ReviewDataError } from "./errors";
import { retryReviewWrite } from "./transaction";

const SUBMISSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
// Prisma Int is a signed 32-bit count of milliseconds.
const MAX_DURATION_MS = 2_147_483_647;

export function assertAttemptId(id: string) {
  if (typeof id !== "string" || !/^c[a-z0-9]{24}$/.test(id)) {
    throw new ReviewDataError("INVALID_ATTEMPT_ID", "Invalid review attempt ID.", 400);
  }
}

function jsonValue(value: unknown, field: string): Prisma.InputJsonValue {
  try {
    const normalized = JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

    if (normalized === undefined) {
      throw new Error("undefined");
    }

    return normalized;
  } catch {
    throw new ReviewDataError("INVALID_JSON_VALUE", `${field} must be JSON serializable.`, 422);
  }
}

export function validateSubmissionId(submissionId: unknown): asserts submissionId is string {
  if (typeof submissionId !== "string" || !SUBMISSION_ID_PATTERN.test(submissionId)) {
    throw new ReviewDataError(
      "INVALID_SUBMISSION_ID",
      "submissionId must contain 8-128 letters, numbers, underscores, or hyphens.",
      422
    );
  }
}

export function normalizeTiming(timing?: CreateReviewAttemptInput["timing"]) {
  const start = timing?.startedAt;
  const timestamp = start instanceof Date ? start.getTime() : typeof start === "string" ? Date.parse(start) : NaN;
  const now = Date.now();
  const duration = timing?.durationMs;

  return {
    startedAt: timestamp >= 0 && timestamp <= now + 15 * 60_000 ? new Date(Math.min(timestamp, now)) : null,
    durationMs: typeof duration === "number" && Number.isInteger(duration) && duration >= 0
      ? Math.min(duration, MAX_DURATION_MS)
      : null
  };
}

export type CreateReviewAttemptInput = {
  sessionId: string;
  submissionId: string;
  challengeSlug: string;
  challengeVersion: string;
  evaluatorVersion: string;
  draft: unknown;
  provisionalFeedback: unknown;
  answerSnapshot: unknown;
  timing?: {
    startedAt?: string | Date | null;
    durationMs?: number | null;
  };
};

export async function createReviewAttempt(input: CreateReviewAttemptInput) {
  validateSubmissionId(input.submissionId);

  if (!input.challengeSlug || !input.challengeVersion || !input.evaluatorVersion) {
    throw new ReviewDataError("INVALID_ATTEMPT", "Challenge and evaluator versions are required.", 422);
  }

  const timing = normalizeTiming(input.timing);
  const db = getDb();

  const select = {
    id: true, status: true, challengeSlug: true, attemptNumber: true,
    isFirstAttempt: true, adjudicationDeadline: true
  } as const;

  return retryReviewWrite(async () => {
    const existing = await db.reviewAttempt.findUnique({
      where: { sessionId_submissionId: { sessionId: input.sessionId, submissionId: input.submissionId } },
      select: {
        ...select, evaluatorVersion: true, provisionalFeedback: true, answerSnapshot: true,
        adjudication: { select: { finalScore: true, feedback: true, createdAt: true } }
      }
    });

    if (existing) {
      if (existing.challengeSlug !== input.challengeSlug) {
        throw new ReviewDataError("SUBMISSION_ID_CONFLICT", "Submission ID belongs to another challenge.", 409);
      }
      return { attempt: existing, idempotent: true as const };
    }

    const attempt = await db.$transaction(async (tx) => {
      const previous = await tx.reviewAttempt.findFirst({
        where: { sessionId: input.sessionId, challengeSlug: input.challengeSlug },
        orderBy: { attemptNumber: "desc" },
        select: { id: true, attemptNumber: true }
      });
      const now = new Date();

      return tx.reviewAttempt.create({
        data: {
          sessionId: input.sessionId,
          submissionId: input.submissionId,
          challengeSlug: input.challengeSlug,
          challengeVersion: input.challengeVersion,
          evaluatorVersion: input.evaluatorVersion,
          attemptNumber: (previous?.attemptNumber ?? 0) + 1,
          isFirstAttempt: previous === null,
          retryOfId: previous?.id,
          rawDraft: jsonValue(input.draft, "draft"),
          provisionalFeedback: jsonValue(input.provisionalFeedback, "provisionalFeedback"),
          answerSnapshot: jsonValue(input.answerSnapshot, "answerSnapshot"),
          startedAt: timing.startedAt,
          durationMs: timing.durationMs,
          adjudicationDeadline: new Date(now.getTime() + 24 * 60 * 60 * 1000)
        },
        select
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    return { attempt, idempotent: false as const };
  });
}

export async function getOwnedReviewAttempt(sessionId: string, attemptId: string) {
  const attempt = await getDb().reviewAttempt.findFirst({
    where: { id: attemptId, sessionId },
    omit: { rawDraft: true, answerSnapshot: true },
    include: { adjudication: { omit: { overrideReason: true, reviewerGithubId: true } } }
  });

  if (!attempt) {
    throw new ReviewDataError("ATTEMPT_NOT_FOUND", "Review attempt not found.", 404);
  }

  return attempt;
}

export function serializeReviewAttempt(attempt: Awaited<ReturnType<typeof getOwnedReviewAttempt>>) {
  return {
    id: attempt.id,
    challengeSlug: attempt.challengeSlug,
    challengeVersion: attempt.challengeVersion,
    evaluatorVersion: attempt.evaluatorVersion,
    attemptNumber: attempt.attemptNumber,
    isFirstAttempt: attempt.isFirstAttempt,
    retryOfId: attempt.retryOfId,
    provisionalFeedback: attempt.provisionalFeedback,
    startedAt: attempt.startedAt,
    durationMs: attempt.durationMs,
    adjudicationDeadline: attempt.adjudicationDeadline,
    status: attempt.status === ReviewAttemptStatus.ADJUDICATED ? "adjudicated" : "pending",
    createdAt: attempt.createdAt,
    final: attempt.adjudication
      ? {
          score: attempt.adjudication.finalScore,
          feedback: attempt.adjudication.feedback,
          itemResults: attempt.adjudication.itemResults,
          falsePositiveResults: attempt.adjudication.falsePositiveResults,
          adjudicatedAt: attempt.adjudication.createdAt
        }
      : null
  };
}
