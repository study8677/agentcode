import { createHash, randomBytes } from "node:crypto";

import type { AnonymousReviewSession } from "@prisma/client";

import { getDb } from "@/lib/db";

import { ReviewDataError } from "./errors";
import { hasPrismaCode } from "./transaction";

export const REVIEW_SESSION_COOKIE = "agentcode_review_session";
export const REVIEW_SESSION_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

function readSessionToken(request: Request): string | null {
  const raw = request.headers.get("cookie");

  if (!raw) {
    return null;
  }

  for (const part of raw.split(";")) {
    const [cookieName, ...cookieValue] = part.trim().split("=");

    if (cookieName === REVIEW_SESSION_COOKIE) {
      try {
        const token = decodeURIComponent(cookieValue.join("="));
        return token.length >= 32 && token.length <= 128 ? token : null;
      } catch {
        return null;
      }
    }
  }

  return null;
}

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function issueToken() {
  return randomBytes(32).toString("base64url");
}

function sessionCookie(token: string, maxAge: number) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";

  return `${REVIEW_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function reviewSessionSetCookie(token: string) {
  return sessionCookie(token, REVIEW_SESSION_MAX_AGE_SECONDS);
}

export function reviewSessionClearCookie() {
  return sessionCookie("", 0);
}

export type ResolvedReviewSession = {
  session: AnonymousReviewSession;
  setCookie: string | null;
};

export async function getReviewSession(request: Request, options: { touch?: boolean } = {}) {
  const token = readSessionToken(request);

  if (!token) {
    return null;
  }

  const db = getDb();
  const session = await db.anonymousReviewSession.findUnique({
    where: { tokenHash: hashToken(token) }
  });

  if (!session) {
    return null;
  }

  const now = new Date();
  const cutoff = new Date(now.getTime() - 5 * 60_000);
  if (options.touch !== false && session.lastSeenAt < cutoff) {
    try {
      return await db.anonymousReviewSession.update({
        where: { id: session.id, tokenHash: session.tokenHash, lastSeenAt: { lt: cutoff } },
        data: { lastSeenAt: now }
      });
    } catch (error) {
      if (!hasPrismaCode(error, "P2025")) throw error;
      // A concurrent poll touched the session, or it was rotated/deleted.
      return db.anonymousReviewSession.findUnique({ where: { tokenHash: session.tokenHash } });
    }
  }

  return session;
}

export async function getOrCreateReviewSession(request: Request): Promise<ResolvedReviewSession> {
  const existing = await getReviewSession(request);

  if (existing) {
    return { session: existing, setCookie: null };
  }

  const db = getDb();
  const token = issueToken();
  const session = await db.anonymousReviewSession.create({
    data: { tokenHash: hashToken(token) }
  });

  return { session, setCookie: reviewSessionSetCookie(token) };
}

export async function requireReviewSession(request: Request) {
  const session = await getReviewSession(request);

  if (!session) {
    throw new ReviewDataError("REVIEW_SESSION_NOT_FOUND", "No active anonymous review session was found.", 401);
  }

  return session;
}

export async function deleteReviewSession(request: Request) {
  const token = readSessionToken(request);
  if (!token) return { deleted: false };

  const result = await getDb().anonymousReviewSession.deleteMany({ where: { tokenHash: hashToken(token) } });
  return { deleted: result.count > 0 };
}
