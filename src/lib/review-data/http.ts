import { isIP } from "node:net";
import { NextResponse } from "next/server";

import { positiveIntEnv } from "@/lib/env";
import { reviewSessionLimiter, reviewSubmitLimiter } from "@/lib/rate-limit";

import { asReviewDataError, ReviewDataError } from "./errors";

const MAX_REQUEST_BYTES = 64 * 1024;

export function isReviewPersistenceEnabled() {
  return process.env.REVIEW_PERSISTENCE_ENABLED === "true";
}

export function requireReviewPersistence() {
  if (!isReviewPersistenceEnabled()) {
    throw new ReviewDataError("PERSISTENCE_DISABLED", "Review persistence is disabled.", 404);
  }
}

export function reviewJson(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export function reviewDataErrorResponse(error: unknown) {
  const normalized = asReviewDataError(error);
  return reviewJson({
    error: normalized.message,
    code: normalized.code,
    ...(normalized.details === undefined ? {} : { details: normalized.details })
  }, normalized.status);
}

export function assertSameOrigin(request: Request) {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return;

  const forbidden = new ReviewDataError("FORBIDDEN_ORIGIN", "A same-origin request is required.", 403);
  const origin = request.headers.get("origin");
  const source = origin ?? request.headers.get("referer");
  if (!source) throw forbidden;

  // The reverse proxy must overwrite forwarded host/protocol with the public values.
  const url = new URL(request.url);
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? url.host;
  const protocol = request.headers.get("x-forwarded-proto") ?? url.protocol.slice(0, -1);
  if (!/^https?$/.test(protocol) || /[\s,/@?#\\]/.test(host)) throw forbidden;

  try {
    const from = new URL(source);
    if (from.username || from.password || (origin !== null && origin !== from.origin)) throw forbidden;
    if (from.origin !== new URL(`${protocol}://${host}`).origin) throw forbidden;
  } catch {
    throw forbidden;
  }
}

export async function readBoundedJsonBody(request: Request): Promise<unknown> {
  const tooLarge = new ReviewDataError("PAYLOAD_TOO_LARGE", "Request body is too large.", 413);
  const invalid = new ReviewDataError("INVALID_JSON", "Invalid JSON body.", 400);
  if (Number(request.headers.get("content-length")) > MAX_REQUEST_BYTES) throw tooLarge;
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new ReviewDataError("UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json.", 415);
  }
  if (!request.body) throw invalid;

  const reader = request.body.getReader();
  const buffer = new Uint8Array(MAX_REQUEST_BYTES);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > MAX_REQUEST_BYTES) {
        void reader.cancel().catch(() => {});
        throw tooLarge;
      }
      buffer.set(value, size);
      size += value.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)));
  } catch (error) {
    throw error === tooLarge ? tooLarge : invalid;
  } finally {
    reader.releaseLock();
  }
}

export function limitReviewWrite(request: Request, action: "SUBMIT" | "SESSION") {
  const address = process.env.REVIEW_TRUST_PROXY === "true" && request.headers.get("x-real-ip");
  const limiter = action === "SUBMIT" ? reviewSubmitLimiter : reviewSessionLimiter;
  const retryMs = limiter.consume(
    address && isIP(address) ? address : "shared",
    positiveIntEnv(`REVIEW_${action}_RATE_LIMIT`, action === "SUBMIT" ? 20 : 10),
    positiveIntEnv(`REVIEW_${action}_RATE_WINDOW_MS`, 60_000)
  );
  if (!retryMs) return null;

  const response = reviewJson({ error: "Too many requests.", code: "RATE_LIMITED" }, 429);
  response.headers.set("Retry-After", String(Math.ceil(retryMs / 1000)));
  return response;
}
