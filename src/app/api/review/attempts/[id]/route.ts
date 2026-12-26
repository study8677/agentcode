import { assertAttemptId, getOwnedReviewAttempt, serializeReviewAttempt } from "@/lib/review-data/attempts";
import { requireReviewPersistence, reviewDataErrorResponse, reviewJson } from "@/lib/review-data/http";
import { requireReviewSession } from "@/lib/review-data/session";

type RouteProps = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: RouteProps) {
  try {
    requireReviewPersistence();
    const { id } = await params;
    assertAttemptId(id);
    const session = await requireReviewSession(request);
    const attempt = await getOwnedReviewAttempt(session.id, id);
    return reviewJson({ attempt: serializeReviewAttempt(attempt) });
  } catch (error) {
    return reviewDataErrorResponse(error);
  }
}
