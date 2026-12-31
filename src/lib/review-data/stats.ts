import { Prisma, ReviewAttemptStatus } from "@prisma/client";

import { getDb } from "@/lib/db";

export const MIN_FINALIZED_SESSIONS = 20;
const MIN_CHALLENGE_SAMPLES = 10;
const finalized = { status: ReviewAttemptStatus.ADJUDICATED, adjudication: { isNot: null } };

export function countFinalizedSessions(db: Prisma.TransactionClient = getDb()) {
  return db.anonymousReviewSession.count({ where: { attempts: { some: finalized } } });
}

export async function getReviewStats() {
  // Keep the publication threshold, denominator and numerator on one snapshot.
  return getDb().$transaction(async (tx) => {
    const totalSessions = await countFinalizedSessions(tx);
    if (totalSessions < MIN_FINALIZED_SESSIONS) {
      return { publishable: false, totalSessions, acceptanceRates: {} };
    }

    const where = { ...finalized, isFirstAttempt: true };
    const totals = await tx.reviewAttempt.groupBy({ by: ["challengeSlug"], where, _count: true });
    const accepted = await tx.reviewAttempt.groupBy({
      by: ["challengeSlug"],
      where: { ...where, adjudication: { finalScore: { gte: 80 } } },
      _count: true
    });
    const passed = new Map(accepted.map(({ challengeSlug, _count }) => [challengeSlug, _count]));
    return {
      publishable: true,
      totalSessions,
      acceptanceRates: Object.fromEntries(totals
        .filter(({ _count }) => _count >= MIN_CHALLENGE_SAMPLES)
        .map(({ challengeSlug, _count }) => [
          challengeSlug, Math.round((passed.get(challengeSlug) ?? 0) / _count * 1_000) / 10
        ]))
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
