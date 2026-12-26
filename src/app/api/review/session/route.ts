import {
  assertSameOrigin, limitReviewWrite, requireReviewPersistence, reviewDataErrorResponse, reviewJson
} from "@/lib/review-data/http";
import { deleteReviewSession, getOrCreateReviewSession, reviewSessionClearCookie } from "@/lib/review-data/session";

export async function POST(request: Request) {
  try {
    requireReviewPersistence();
    const limited = limitReviewWrite(request, "SESSION");
    if (limited) return limited;

    const { setCookie } = await getOrCreateReviewSession(request);
    const response = reviewJson({ active: true });
    if (setCookie) response.headers.set("Set-Cookie", setCookie);
    return response;
  } catch (error) {
    return reviewDataErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    requireReviewPersistence();
    assertSameOrigin(request);
    const result = await deleteReviewSession(request);
    const response = reviewJson(result);
    response.headers.set("Set-Cookie", reviewSessionClearCookie());
    return response;
  } catch (error) {
    return reviewDataErrorResponse(error);
  }
}
