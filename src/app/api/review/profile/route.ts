import { requireReviewPersistence, reviewDataErrorResponse, reviewJson } from "@/lib/review-data/http";
import { getReviewProfile } from "@/lib/review-data/profile";
import { requireReviewSession } from "@/lib/review-data/session";

export async function GET(request: Request) {
  try {
    requireReviewPersistence();
    const session = await requireReviewSession(request);
    return reviewJson(await getReviewProfile(session.id));
  } catch (error) {
    return reviewDataErrorResponse(error);
  }
}
