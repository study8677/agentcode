import {
  adjudicateReviewAttempt,
  assertSameOrigin,
  authenticateReviewer,
  getReviewAttemptForAdmin,
  readBoundedJsonBody,
  reviewDataErrorResponse,
  reviewJson
} from "@/lib/review-data";

type RouteProps = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: RouteProps) {
  try {
    await authenticateReviewer();
    const { id } = await params;
    const attempt = await getReviewAttemptForAdmin(id);
    return reviewJson({ attempt });
  } catch (error) {
    return reviewDataErrorResponse(error);
  }
}

export async function POST(request: Request, { params }: RouteProps) {
  try {
    assertSameOrigin(request);
    const reviewer = await authenticateReviewer();
    const { id } = await params;
    const input = await readBoundedJsonBody(request);
    const adjudication = await adjudicateReviewAttempt(id, reviewer.githubId, input);
    return reviewJson({ adjudication });
  } catch (error) {
    return reviewDataErrorResponse(error);
  }
}
