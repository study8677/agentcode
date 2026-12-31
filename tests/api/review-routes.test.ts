import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST as submit } from "@/app/api/review/[slug]/submit/route";
import { GET as attempt } from "@/app/api/review/attempts/[id]/route";
import { GET as profile } from "@/app/api/review/profile/route";
import { DELETE, POST as start } from "@/app/api/review/session/route";
import { GET as stats } from "@/app/api/review/stats/route";
import * as challenges from "@/lib/challenges/review";
import { reviewSessionLimiter, reviewSubmitLimiter } from "@/lib/rate-limit";
import { REVIEW_SESSION_COOKIE } from "@/lib/review-data/session";

const { db, getDb } = vi.hoisted(() => {
  const tx = {
    anonymousReviewSession: {
      findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), deleteMany: vi.fn(), count: vi.fn()
    },
    reviewAttempt: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), groupBy: vi.fn(), create: vi.fn() }
  };
  const db = {
    ...tx,
    $transaction: vi.fn((arg: ((client: typeof tx) => unknown) | Promise<unknown>[]) =>
      Array.isArray(arg) ? Promise.all(arg) : arg(tx))
  };
  return { db, getDb: vi.fn(() => db) };
});
vi.mock("@/lib/db", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/db")>(), getDb }));

const origin = "https://reviews.test";
const id = "c" + "1".repeat(24);
const slug = "003-next-server-actions-ssrf";
const attemptParams = { params: Promise.resolve({ id }) };
const submitParams = { params: Promise.resolve({ slug }) };
const cookie = REVIEW_SESSION_COOKIE + "=" + "t".repeat(43);
const sessions = db.anonymousReviewSession;
const attempts = db.reviewAttempt;
const finding = { id: "one", problem: "Missing validation", fileName: "ai-pr.diff", severity: "high", lineNumber: 1 };
const draft = { mergeDecision: "no", conclusion: "Please validate this input.", findings: [finding] };
const body = { submissionId: "submission-one", draft };

function request(method = "GET") {
  return new Request(origin, { method, headers: { cookie, origin } });
}

function post(data: unknown = body) {
  return new Request(origin, {
    method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(data)
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("REVIEW_PERSISTENCE_ENABLED", "true");
  sessions.findUnique.mockResolvedValue({ id: "owner", lastSeenAt: new Date(), tokenHash: "hash" });
  sessions.create.mockResolvedValue({ id: "new" });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  reviewSessionLimiter.reset();
  reviewSubmitLimiter.reset();
  vi.useRealTimers();
});

it("gates every persistence endpoint before touching the database", async () => {
  vi.stubEnv("REVIEW_PERSISTENCE_ENABLED", "false");
  for (const response of [
    await start(request("POST")), await DELETE(request("DELETE")), await profile(request()),
    await attempt(request(), attemptParams)
  ]) {
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  expect(await (await stats()).json()).toEqual({ publishable: false, totalSessions: 0, acceptanceRates: {} });
  expect(getDb).not.toHaveBeenCalled();
});

describe("anonymous sessions", () => {
  it.each(["production", "development"] as const)("issues and expires protected cookies in %s", async (env) => {
    vi.stubEnv("NODE_ENV", env);
    const created = await start(new Request(origin, { method: "POST" }));
    const issued = created.headers.get("set-cookie");
    expect(issued).toMatch(/agentcode_review_session=[\w-]{43};/);
    expect(await created.json()).toEqual({ active: true });
    sessions.deleteMany.mockResolvedValue({ count: 0 });
    const deleted = await DELETE(request("DELETE"));
    expect(await deleted.json()).toEqual({ deleted: false });
    const cleared = deleted.headers.get("set-cookie");
    expect(cleared).toContain("Max-Age=0");
    for (const value of [issued, cleared]) {
      expect(value).toContain("SameSite=Lax");
      expect(value).toContain("HttpOnly");
      expect(value).toContain("Path=/");
      expect(value?.includes("Secure")).toBe(env === "production");
    }
  });

  it("rejects cross-origin cookie writes before session lookup", async () => {
    const headers = { cookie, origin: "https://other.test" };
    for (const response of [
      await start(new Request(origin, { method: "POST", headers })),
      await DELETE(new Request(origin, { method: "DELETE", headers }))
    ]) {
      expect(response.status).toBe(403);
      expect(response.headers.has("set-cookie")).toBe(false);
    }
    expect(getDb).not.toHaveBeenCalled();
  });

  it("limits session creation before allocating a second session", async () => {
    vi.stubEnv("REVIEW_SESSION_RATE_LIMIT", "1");
    const create = () => start(new Request(origin, { method: "POST" }));
    expect((await create()).status).toBe(200);
    expect((await create()).status).toBe(429);
    expect(sessions.create).toHaveBeenCalledOnce();
  });

  it("polls without rewriting fresh sessions, and handles deletion between lookup and touch", async () => {
    attempts.findFirst.mockResolvedValue({ id, status: "PENDING" });
    expect((await attempt(request(), attemptParams)).status).toBe(200);
    expect((await attempt(request(), attemptParams)).status).toBe(200);
    expect(sessions.update).not.toHaveBeenCalled();
    sessions.findUnique.mockResolvedValueOnce({ id: "owner", tokenHash: "hash", lastSeenAt: new Date(0) })
      .mockResolvedValueOnce(null);
    sessions.update.mockRejectedValueOnce(Object.assign(new Error(), { code: "P2025" }));
    expect((await attempt(request(), attemptParams)).status).toBe(401);
    expect(sessions.update).toHaveBeenCalledOnce();
  });
});

it("checks the ID before the session and queries only within the owner's session", async () => {
  expect((await attempt(request(), { params: Promise.resolve({ id: "bad" }) })).status).toBe(400);
  expect(getDb).not.toHaveBeenCalled();
  attempts.findFirst.mockResolvedValueOnce(null);
  expect((await attempt(request(), attemptParams)).status).toBe(404);
  expect(attempts.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id, sessionId: "owner" } }));
});

it("returns the ten newest attempts across challenges with a narrow selection", async () => {
  const rows = Array.from({ length: 12 }, (_, n) => ({
    id: String(n), createdAt: new Date(2026, 0, 12 - n), challengeSlug: n === 0 ? "aaa" : "zzz",
    status: "PENDING", isFirstAttempt: true
  }));
  attempts.findMany.mockResolvedValue(rows);
  const result = await (await profile(request())).json();
  expect(result.recentAttempts).toHaveLength(10);
  expect(result.recentAttempts[0]).toMatchObject({ attemptId: "0", challengeSlug: "aaa" });
  const query = attempts.findMany.mock.calls[0][0];
  expect(query.orderBy[0]).toEqual({ createdAt: "desc" });
  expect(query.select).not.toHaveProperty("rawDraft");
  expect(query.select).not.toHaveProperty("answerSnapshot");
});

it("counts adjudicated sessions and aggregates first attempts in the database with publication thresholds", async () => {
  vi.useFakeTimers();
  sessions.count.mockResolvedValueOnce(19).mockResolvedValueOnce(20);
  expect(await (await stats()).json()).toMatchObject({ publishable: false, totalSessions: 19 });
  expect(sessions.count).toHaveBeenCalledWith({
    where: { attempts: { some: { status: "ADJUDICATED", adjudication: { isNot: null } } } }
  });
  expect(attempts.groupBy).not.toHaveBeenCalled();
  vi.advanceTimersByTime(61_000);
  attempts.groupBy.mockResolvedValueOnce([
    { challengeSlug: slug, _count: 12 }, { challengeSlug: "small", _count: 9 }, { challengeSlug: "zero", _count: 11 }
  ]).mockResolvedValueOnce([{ challengeSlug: slug, _count: 10 }]);
  expect(await (await stats()).json()).toEqual({
    publishable: true, totalSessions: 20, acceptanceRates: { [slug]: 83.3, zero: 0 }
  });
  await stats();
  expect(attempts.groupBy).toHaveBeenCalledTimes(2);
  expect(db.$transaction).toHaveBeenCalledTimes(2);
  expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "RepeatableRead" });
  expect(attempts.groupBy.mock.calls[1][0].where).toEqual({
    isFirstAttempt: true, status: "ADJUDICATED", adjudication: { finalScore: { gte: 80 } }
  });
  expect(attempts.findMany).not.toHaveBeenCalled();
});

describe("public submissions", () => {
  it.each(["shadow", "legacy", "v2"])("replays the original %s feedback and published decision on a retry", async (mode) => {
    vi.stubEnv("REVIEW_EVALUATOR_MODE", mode === "v2" ? "legacy" : "v2");
    const feedback = { score: 52, evaluatorVersion: mode === "v2" ? "review-evaluator-v2" : "review-evaluator-v2-legacy-compat" };
    const shadowFeedback = mode === "shadow" ? { score: 75 } : null;
    const reveal = { challengeVersion: "original" };
    const createdAt = new Date(0);
    attempts.findUnique.mockResolvedValueOnce({
      id, challengeSlug: slug, status: "ADJUDICATED", evaluatorVersion: feedback.evaluatorVersion,
      provisionalFeedback: shadowFeedback ? { ...feedback, shadowEvaluation: shadowFeedback } : feedback,
      answerSnapshot: reveal,
      adjudication: { finalScore: 80, feedback: "Verified", createdAt, overrideReason: "private", reviewerGithubId: "42" }
    });
    const response = await submit(post(), submitParams);
    const result = await response.json();
    expect(result).toMatchObject({ idempotent: true, evaluatorMode: mode, shadowFeedback, reveal });
    expect(result.feedback).toEqual(feedback);
    expect(result.attempt.final).toEqual({ score: 80, feedback: "Verified", adjudicatedAt: createdAt.toISOString() });
    expect(attempts.create).not.toHaveBeenCalled();
  });

  it.each([
    {}, { draft }, { ...body, draft: { ...draft, conclusion: "   short   " } },
    { ...body, draft: { ...draft, mergeDecision: "" } }, { ...body, draft: { ...draft, findings: [] } },
    ...[{ lineNumber: true }, { problem: "  " }, { id: "a".repeat(129) }, { fileName: "__proto__" },
      { fileName: "toString" }, { fileName: "constructor" }].map((override) => ({
      ...body, draft: { ...draft, findings: [{ ...finding, ...override }] }
    }))
  ])("rejects incomplete or malformed drafts before session creation (case %#)", async (data) => {
    const response = await submit(post(data), submitParams);
    expect(response.status).toBe(422);
    expect(await response.json()).not.toHaveProperty("reveal");
    expect(getDb).not.toHaveBeenCalled();
  });

  it("limits submissions across slugs without trusting arbitrary client headers", async () => {
    vi.stubEnv("REVIEW_PERSISTENCE_ENABLED", "false");
    vi.stubEnv("REVIEW_SUBMIT_RATE_LIMIT", "1");
    expect((await submit(post(), submitParams)).status).toBe(200);
    const next = post();
    next.headers.set("x-real-ip", "192.0.2.2");
    const response = await submit(next, { params: Promise.resolve({ slug: "other" }) });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBeTruthy();
    expect(await response.json()).toMatchObject({ code: "RATE_LIMITED" });
  });

  it("cancels a chunked stream at the byte cap despite a misleading Content-Length", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(32_769)); }, cancel
    });
    const init: RequestInit & { duplex: "half" } = {
      method: "POST", body: stream, headers: { "content-type": "application/json", "content-length": "10" },
      duplex: "half"
    };
    const response = await submit(new Request(origin, init), submitParams);
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(getDb).not.toHaveBeenCalled();
  });

  it("returns safe JSON on malformed JSON or challenge loader errors", async () => {
    const malformed = new Request(origin, { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
    expect((await submit(malformed, submitParams)).status).toBe(400);
    vi.spyOn(challenges, "getReviewChallenge").mockImplementationOnce(() => { throw new Error("internal details"); });
    const response = await submit(post(), submitParams);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("internal details");
  });

  it.each(["\0", "\ud800", "\udfff"])("rejects JSON escapes that cannot be persisted (case %#)", async (value) => {
    const response = await submit(post({ ...body, draft: { ...draft, tests: value } }), submitParams);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "INVALID_JSON" });
    expect(getDb).not.toHaveBeenCalled();
  });

  it("stores a long-lived draft despite future clock skew, clamping the database Int duration", async () => {
    attempts.findUnique.mockResolvedValue(null);
    attempts.findFirst.mockResolvedValue(null);
    attempts.create.mockResolvedValue({ id, status: "PENDING", attemptNumber: 1 });
    const timing = { startedAt: new Date(Date.now() + 300_000), durationMs: 90 * 86_400_000 };
    const response = await submit(post({ ...body, timing }), submitParams);
    expect(await response.json()).toMatchObject({ persistence: "stored", attempt: { id } });
    const { data } = attempts.create.mock.calls[0][0];
    expect(data.startedAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(data.durationMs).toBe(2_147_483_647);
  });
});
