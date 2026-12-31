import { z } from "zod";

import { getReviewChallenge } from "@/lib/challenges/review";
import {
  ReviewDraftValidationError,
  scoreReviewDraft,
  scoreReviewDraftLegacyCompat
} from "@/lib/challenges/review-submission";
import { createReviewAttempt, validateSubmissionId } from "@/lib/review-data/attempts";
import {
  isReviewPersistenceEnabled, limitReviewWrite, readBoundedJsonBody, reviewDataErrorResponse, reviewJson
} from "@/lib/review-data/http";
import { getOrCreateReviewSession } from "@/lib/review-data/session";

type ReviewSubmitRouteProps = { params: Promise<{ slug: string }> };

const findingText = z.string().max(2_000);
const submissionSchema = z.strictObject({
  submissionId: z.string().max(128).optional(),
  draft: z.strictObject({
    mergeDecision: z.enum(["yes", "no", "unknown"]),
    conclusion: z.string().max(4_000).trim().min(10),
    findings: z.array(z.strictObject({
      id: z.string().max(128).trim().min(1),
      fileName: z.string().min(1).max(255),
      lineNumber: z.int().positive(),
      severity: z.string().min(1).max(16),
      blocksMerge: z.boolean().optional(),
      problem: findingText.trim().min(1),
      evidence: findingText.optional(),
      impact: findingText.optional(),
      fix: findingText.default("")
    })).min(1).max(20),
    tests: z.string().max(4_000).default("")
  }),
  timing: z.object({
    startedAt: z.string().max(64).catch("").optional(),
    durationMs: z.number().nullable().catch(null).optional()
  }).optional().catch(undefined)
});

export async function POST(request: Request, { params }: ReviewSubmitRouteProps) {
  try {
    const limited = limitReviewWrite(request, "SUBMIT");
    if (limited) return limited;

    const { slug } = await params;
    const challenge = getReviewChallenge(slug);
    if (!challenge) {
      return reviewJson({ error: "Review challenge not found.", code: "CHALLENGE_NOT_FOUND" }, 404);
    }

    const parsed = submissionSchema.safeParse(await readBoundedJsonBody(request));
    if (!parsed.success) {
      return reviewJson({
        error: "Review draft failed validation.",
        code: "INVALID_REVIEW_DRAFT",
        issues: parsed.error.issues.slice(0, 20).map(({ path, message }) => ({ path: path.join("."), message }))
      }, 422);
    }

    const { draft, submissionId, timing } = parsed.data;
    const persist = isReviewPersistenceEnabled();
    const mode = process.env.REVIEW_EVALUATOR_MODE;
    const evaluatorMode = mode === "legacy" || mode === "shadow" ? mode : "v2";
    const { scoringHints } = challenge.metadata;
    const feedback = evaluatorMode === "v2"
      ? scoreReviewDraft(draft, scoringHints, challenge.reveal)
      : scoreReviewDraftLegacyCompat(draft, scoringHints, challenge.reveal);
    const shadowFeedback = evaluatorMode === "shadow" ? scoreReviewDraft(draft, scoringHints, challenge.reveal) : null;

    if (!persist) {
      return reviewJson({
        attempt: null, feedback, shadowFeedback, reveal: challenge.reveal, persistence: "disabled", evaluatorMode
      });
    }

    validateSubmissionId(submissionId);
    const { session, setCookie } = await getOrCreateReviewSession(request);
    const { attempt, idempotent } = await createReviewAttempt({
      sessionId: session.id,
      submissionId,
      challengeSlug: slug,
      challengeVersion: feedback.challengeVersion,
      evaluatorVersion: feedback.evaluatorVersion,
      draft,
      provisionalFeedback: shadowFeedback ? { ...feedback, shadowEvaluation: shadowFeedback } : feedback,
      answerSnapshot: challenge.reveal,
      timing
    });
    // A retry can arrive after adjudication or an evaluator mode change.
    const stored = idempotent ? attempt.provisionalFeedback : null;
    const { shadowEvaluation, ...originalFeedback } =
      stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
    const originalMode = shadowEvaluation ? "shadow"
      : idempotent && attempt.evaluatorVersion.endsWith("-legacy-compat") ? "legacy" : "v2";
    const final = idempotent && attempt.adjudication;
    const response = reviewJson({
      attempt: {
        id: attempt.id,
        status: attempt.status === "ADJUDICATED" ? "adjudicated" : "pending",
        attemptNumber: attempt.attemptNumber,
        isFirstAttempt: attempt.isFirstAttempt,
        adjudicationDeadline: attempt.adjudicationDeadline,
        ...(final && { final: {
          score: final.finalScore, feedback: final.feedback, adjudicatedAt: final.createdAt
        } })
      },
      feedback: idempotent ? originalFeedback : feedback,
      shadowFeedback: idempotent ? shadowEvaluation ?? null : shadowFeedback,
      reveal: idempotent ? attempt.answerSnapshot : challenge.reveal,
      persistence: "stored",
      idempotent,
      evaluatorMode: idempotent ? originalMode : evaluatorMode
    });

    if (setCookie) {
      response.headers.set("Set-Cookie", setCookie);
    }

    return response;
  } catch (error) {
    if (error instanceof ReviewDraftValidationError) {
      return reviewJson({ error: error.message, code: "INVALID_REVIEW_DRAFT", issues: error.issues }, 422);
    }
    return reviewDataErrorResponse(error);
  }
}
