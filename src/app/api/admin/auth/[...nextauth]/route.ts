import type { NextRequest } from "next/server";

import { isReviewAdminEnabled, reviewerAuthHandlers } from "@/lib/review-data/admin-auth";
import { reviewJson } from "@/lib/review-data/http";

function authRoute(method: "GET" | "POST") {
  return async (request: NextRequest) => {
    if (!isReviewAdminEnabled()) {
      return reviewJson({ code: "ADMIN_DISABLED", error: "Review administration is disabled." }, 404);
    }

    // Redirect responses from Auth.js may have immutable headers.
    const result = await reviewerAuthHandlers[method](request);
    const response = new Response(result.body, result);
    response.headers.set("Cache-Control", "no-store");
    return response;
  };
}

export const GET = authRoute("GET");
export const POST = authRoute("POST");
