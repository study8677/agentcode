import { assertSameOrigin, reviewJson, authenticateReviewer, purgeExpiredReviewData, reviewDataErrorResponse } from "@/lib/review-data";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    await authenticateReviewer();
    return reviewJson(await purgeExpiredReviewData());
  } catch (error) {
    return reviewDataErrorResponse(error);
  }
}
