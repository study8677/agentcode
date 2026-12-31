import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { adjudicateReviewAttempt, type AdjudicationInput } from "@/lib/review-data/adjudication";
import { createReviewAttempt } from "@/lib/review-data/attempts";

const db = vi.hoisted(() => {
  const tx = {
    reviewAttempt: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
    reviewAdjudication: { create: vi.fn() }
  };
  return { ...tx, $transaction: vi.fn((fn: (client: typeof tx) => unknown) => fn(tx)) };
});
vi.mock("@/lib/db", () => ({ getDb: () => db }));

const id = "c" + "a".repeat(24);
const submission = {
  sessionId: "session", submissionId: "submission-001", challengeSlug: "first", challengeVersion: "v1",
  evaluatorVersion: "v2", draft: {}, provisionalFeedback: {}, answerSnapshot: { requiredFindings: [{ id: "risk" }] }
};
const decision: AdjudicationInput = {
  mergeDecision: "hit",
  items: [{ rubricItemId: "risk", core: "hit", impact: "hit", testQuality: "hit", fixOrRationale: "hit" }],
  falsePositives: [], contradictionConfirmed: false, feedback: "Good", overrideReason: "Verified"
};
const attempt = { id, ...submission, status: "PENDING", adjudication: null, attemptNumber: 1 };

function conflict(code: string) {
  return new Prisma.PrismaClientKnownRequestError("write conflict", { code, clientVersion: "test" });
}

beforeEach(() => {
  vi.clearAllMocks();
  db.reviewAttempt.findUnique.mockResolvedValue(null);
  db.reviewAttempt.findFirst.mockResolvedValue(null);
  db.reviewAttempt.create.mockResolvedValue(attempt);
});

describe("serializable attempt creation", () => {
  it.each(["P2034", "P2002"])("recomputes attempt numbers after %s", async (code) => {
    db.reviewAttempt.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(attempt);
    db.reviewAttempt.create.mockRejectedValueOnce(conflict(code));
    const result = await createReviewAttempt(submission);
    expect(result.idempotent).toBe(false);
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(db.$transaction).toHaveBeenLastCalledWith(expect.any(Function), { isolationLevel: "Serializable" });
    expect(db.reviewAttempt.create.mock.calls[1][0].data).toMatchObject({
      isFirstAttempt: false, attemptNumber: 2, retryOfId: id
    });
  });

  it.each(["P2034", "P2002"])("returns a concurrent winner idempotently after %s", async (code) => {
    db.reviewAttempt.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(attempt);
    db.$transaction.mockRejectedValueOnce(conflict(code));
    expect(await createReviewAttempt(submission)).toEqual({ idempotent: true, attempt });
    expect(db.reviewAttempt.findUnique).toHaveBeenCalledTimes(2);
    expect(db.$transaction).toHaveBeenCalledOnce();
  });

  it.each([true, false])("rejects cross-challenge submission IDs (race=%s)", async (race) => {
    if (race) {
      db.reviewAttempt.findUnique.mockResolvedValueOnce(null);
      db.$transaction.mockRejectedValueOnce(conflict("P2002"));
    }
    db.reviewAttempt.findUnique.mockResolvedValueOnce({ ...attempt, challengeSlug: "second" });
    await expect(createReviewAttempt(submission)).rejects.toMatchObject({
      code: "SUBMISSION_ID_CONFLICT", status: 409
    });
    expect(db.reviewAttempt.create).not.toHaveBeenCalled();
  });

  it("bounds retries and propagates unrelated failures immediately", async () => {
    for (let i = 0; i < 3; i++) db.$transaction.mockRejectedValueOnce(conflict("P2034"));
    await expect(createReviewAttempt(submission)).rejects.toMatchObject({ status: 409 });
    expect(db.$transaction).toHaveBeenCalledTimes(3);
    db.$transaction.mockRejectedValueOnce(conflict("P1001"));
    await expect(createReviewAttempt(submission)).rejects.toMatchObject({ code: "P1001" });
    expect(db.$transaction).toHaveBeenCalledTimes(4);
  });
});

describe("immutable adjudications", () => {
  it.each(["P2002", "P2034"])("returns 409 after another reviewer wins (%s)", async (code) => {
    db.reviewAttempt.findUnique.mockResolvedValueOnce(attempt)
      .mockResolvedValueOnce({ ...attempt, status: "ADJUDICATED", adjudication: { id: "final" } });
    db.reviewAdjudication.create.mockRejectedValueOnce(conflict(code));
    await expect(adjudicateReviewAttempt(id, "42", decision)).rejects.toMatchObject({
      status: 409, code: "ALREADY_ADJUDICATED"
    });
    expect(db.reviewAdjudication.create).toHaveBeenCalledOnce();
    expect(db.reviewAttempt.update).not.toHaveBeenCalled();
  });

  it("retries a transient serialization failure while the attempt remains pending", async () => {
    db.reviewAttempt.findUnique.mockResolvedValue(attempt);
    db.$transaction.mockRejectedValueOnce(conflict("P2034"));
    db.reviewAdjudication.create.mockResolvedValueOnce({ id: "final" });
    expect(await adjudicateReviewAttempt(id, "42", decision)).toEqual({ id: "final" });
    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(db.reviewAttempt.update).toHaveBeenCalledWith({
      where: { id }, data: { status: "ADJUDICATED" }
    });
  });
});
