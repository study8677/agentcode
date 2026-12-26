import { isReviewPersistenceEnabled, reviewDataErrorResponse, reviewJson } from "@/lib/review-data/http";
import { getReviewStats } from "@/lib/review-data/stats";

export const dynamic = "force-dynamic";

let cached: { expires: number; stats: ReturnType<typeof getReviewStats> } | undefined;

export async function GET() {
  if (!isReviewPersistenceEnabled()) {
    return reviewJson({ publishable: false, totalSessions: 0, acceptanceRates: {} });
  }

  try {
    if (!cached || cached.expires <= Date.now()) {
      cached = { expires: Date.now() + 60_000, stats: getReviewStats() };
    }
    return reviewJson(await cached.stats);
  } catch (error) {
    cached = undefined;
    return reviewDataErrorResponse(error);
  }
}
