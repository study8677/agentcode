import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as auth from "@/app/api/admin/auth/[...nextauth]/route";
import { POST as retain } from "@/app/api/admin/retention/route";
import { GET as queue } from "@/app/api/admin/reviews/route";
import { GET, POST } from "@/app/api/admin/reviews/[id]/route";
import { falsePositiveRules } from "@/lib/review-data/adjudication";

const { db, session, handler } = vi.hoisted(() => {
  const tx = {
    reviewAttempt: {
      findUnique: vi.fn(), update: vi.fn(), findMany: vi.fn(), updateMany: vi.fn()
    },
    reviewAdjudication: { create: vi.fn() },
    anonymousReviewSession: { deleteMany: vi.fn() }
  };
  return {
    db: { ...tx, $transaction: vi.fn((fn: (client: typeof tx) => unknown) => fn(tx)) },
    session: vi.fn(),
    handler: vi.fn()
  };
});
vi.mock("@/lib/db", () => ({ getDb: () => db }));
vi.mock("next-auth", () => ({ default: () => ({ auth: session, handlers: { GET: handler, POST: handler } }) }));
vi.mock("next-auth/providers/github", () => ({ default: {} }));

const origin = "https://reviews.test";
const id = "c" + "a".repeat(24);
const context = { params: Promise.resolve({ id }) };
const item = { rubricItemId: "core", core: "hit", impact: "hit", testQuality: "partial", fixOrRationale: "miss" };
const payload = {
  mergeDecision: "hit", items: [item], falsePositives: [{ ruleId: "rule", confirmed: false }],
  contradictionConfirmed: false, feedback: "Approved", overrideReason: "Verified manually"
};
const snapshot = {
  requiredFindings: [{ id: "core" }],
  disallowedConclusions: [{ id: "rule", description: "Incorrect conclusion" }]
};

function post(data: unknown = payload, headers: Record<string, string> = { origin }) {
  return new Request(origin + "/api/admin/reviews/" + id, {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: typeof data === "string" ? data : JSON.stringify(data)
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("REVIEW_ADMIN_ENABLED", "true");
  vi.stubEnv("REVIEWER_GITHUB_IDS", " 42, 7 ");
  session.mockResolvedValue({ reviewerGithubId: "42" });
  db.reviewAttempt.findUnique.mockResolvedValue({ id, status: "PENDING", answerSnapshot: snapshot });
  db.reviewAdjudication.create.mockResolvedValue({ id: "final" });
});

afterEach(() => vi.unstubAllEnvs());

describe("admin authentication and request origin", () => {
  it("gates both auth methods before invoking NextAuth", async () => {
    vi.stubEnv("REVIEW_ADMIN_ENABLED", "false");
    for (const method of ["GET", "POST"] as const) {
      const response = await auth[method](new NextRequest(origin + "/api/admin/auth/session", { method }));
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(handler).not.toHaveBeenCalled();
    vi.stubEnv("REVIEW_ADMIN_ENABLED", "true");
    handler.mockResolvedValue(Response.redirect(origin + "/signin"));
    const redirect = await auth.GET(new NextRequest(origin));
    expect(redirect.headers.get("cache-control")).toBe("no-store");
    expect(redirect.headers.get("location")).toBe(origin + "/signin");
    expect(redirect.status).toBe(302);
    expect(handler).toHaveBeenCalledOnce();
  });

  it("requires an allowlisted reviewer", async () => {
    session.mockResolvedValue({ reviewerGithubId: "41" });
    expect((await POST(post(), context)).status).toBe(401);
    expect((await retain(post())).status).toBe(401);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    {}, { origin: "null" }, { origin: "http://reviews.test" }, { origin: origin + ":8443" },
    { referer: "https://other.test/" }, { origin: "https://sub.reviews.test", referer: origin }
  ] as Record<string, string>[])("rejects untrusted or missing origins %j", async (headers) => {
    for (const response of [await POST(post(payload, headers), context), await retain(post({}, headers))]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "FORBIDDEN_ORIGIN" });
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.reviewAttempt.updateMany).not.toHaveBeenCalled();
  });

  it("supports forwarded public origins and uses the Referer when Origin is absent", async () => {
    const response = await POST(post(payload, {
      origin: "https://public.test", "x-forwarded-host": "public.test", "x-forwarded-proto": "https"
    }), context);
    expect(response.status).toBe(200);
    expect(db.reviewAdjudication.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ reviewerGithubId: "42", attemptId: id, finalScore: 80 })
    });
    expect(falsePositiveRules(snapshot)).toEqual([{ id: "rule", label: "Incorrect conclusion" }]);

    db.reviewAttempt.updateMany.mockResolvedValue({ count: 3 });
    db.anonymousReviewSession.deleteMany.mockResolvedValue({ count: 2 });
    const result = await retain(post({}, { referer: origin + "/admin" }));
    expect(await result.json()).toMatchObject({ rawDraftsPurged: 3, sessionsDeleted: 2 });
    expect(result.headers.get("cache-control")).toBe("no-store");
  });
});

describe("strict adjudication", () => {
  it("rejects invalid attempt IDs before database access", async () => {
    const invalid = { params: Promise.resolve({ id: "../bad" }) };
    expect((await GET(new Request(origin), invalid)).status).toBe(400);
    expect((await POST(post(), invalid)).status).toBe(400);
    expect(db.reviewAttempt.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ["{", 400, "INVALID_JSON"], ["界".repeat(22_000), 413, "PAYLOAD_TOO_LARGE"]
  ] as const)("rejects invalid or oversized JSON with status $1", async (body, status, code) => {
    const response = await POST(post(body), context);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    { mergeDecision: "oops" }, { mergeDecision: undefined }, { items: [{ ...item, core: undefined }] },
    { items: [{ ...item, testQuality: "bad" }] }, { items: [{ ...item, impact: null }] },
    { items: [{ ...item, fixOrRationale: 1 }] }, { items: [item, item] }, { items: [] },
    { items: [{ ...item, rubricItemId: "unknown" }] }, { falsePositives: [{ ruleId: "unknown", confirmed: true }] },
    { falsePositives: [...payload.falsePositives, ...payload.falsePositives] },
    { contradictionConfirmed: "false" }, { feedback: " " }, { overrideReason: "x".repeat(4001) },
    { verdict: "hit" }
  ])("rejects invalid input before creating immutable results (case %#)", async (override) => {
    const response = await POST(post({ ...payload, ...override }), context);
    expect(response.status).toBe(422);
    expect(db.reviewAdjudication.create).not.toHaveBeenCalled();
    expect(db.reviewAttempt.update).not.toHaveBeenCalled();
  });

  it("requires application/json", async () => {
    expect((await POST(post(payload, { origin, "content-type": "text/plain" }), context)).status).toBe(415);
  });
});

it("excludes the cursor by ID even when it leaves the overdue queue between pages", async () => {
  const second = "c" + "b".repeat(24);
  db.reviewAttempt.findMany.mockResolvedValueOnce([{ id }, { id: second }]).mockResolvedValueOnce([{ id: second }]);
  const url = origin + "/api/admin/reviews?status=overdue&limit=1";
  expect(await (await queue(new Request(url))).json()).toEqual({ attempts: [{ id }], nextCursor: id });
  expect(await (await queue(new Request(url + "&cursor=" + id))).json()).toEqual({
    attempts: [{ id: second }], nextCursor: null
  });
  const secondQuery = db.reviewAttempt.findMany.mock.calls[1][0];
  expect(secondQuery.skip ?? 0).toBe(0);
  expect(secondQuery).toMatchObject({
    cursor: { id }, take: 2,
    where: { id: { not: id }, status: "PENDING", adjudicationDeadline: { lt: expect.any(Date) } },
    orderBy: [{ adjudicationDeadline: "asc" }, { createdAt: "asc" }, { id: "asc" }]
  });
  expect((await queue(new Request(url + "&cursor=bad"))).status).toBe(400);
  expect(db.reviewAttempt.findMany).toHaveBeenCalledTimes(2);
});
