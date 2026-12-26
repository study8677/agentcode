import { Prisma, ReviewAttemptStatus } from "@prisma/client";

import { getDb } from "@/lib/db";

export const MIN_FINALIZED_SESSIONS = 20;
const MIN_CHALLENGE_SAMPLES = 10;
const finalized = { status: ReviewAttemptStatus.ADJUDICATED, adjudication: { isNot: null } };

export function countFinalizedSessions() {
  return getDb().anonymousReviewSession.count({ where: { attempts: { some: finalized } } });
}

export async function getReviewStats() {
  const totalSessions = await countFinalizedSessions();
  if (totalSessions < MIN_FINALIZED_SESSIONS) {
    return { publishable: false, totalSessions, acceptanceRates: {} };
  }

  const db = getDb();
  const where = { ...finalized, isFirstAttempt: true };
  const countAll = db.reviewAttempt.groupBy({ by: ["challengeSlug"], where, _count: true });
  const countAccepted = db.reviewAttempt.groupBy({
    by: ["challengeSlug"],
    where: { ...where, adjudication: { finalScore: { gte: 80 } } },
    _count: true
  });
  // A concurrent adjudication must not be counted in only the numerator.
  const [totals, accepted] = await db.$transaction([countAll, countAccepted], {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead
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
}
