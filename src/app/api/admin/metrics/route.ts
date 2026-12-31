import { reviewJson, authenticateReviewer, getReviewMetrics, reviewDataErrorResponse } from "@/lib/review-data";

export async function GET() {
  try {
    await authenticateReviewer();
    return reviewJson(await getReviewMetrics());
  } catch (error) {
    return reviewDataErrorResponse(error);
  }
}
