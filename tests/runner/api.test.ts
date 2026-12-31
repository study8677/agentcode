import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as getRun } from "../../src/app/api/task/runs/[id]/route";
import { POST as submitTask } from "../../src/app/api/task/[slug]/submit/route";
import { taskSubmitLimiter } from "../../src/lib/rate-limit";
import * as challenge from "../../src/lib/task-runner/challenge";
import { TASK_REQUEST_MAX_BYTES } from "../../src/lib/task-runner/http";
import { InMemoryTaskRepository, registerTaskRepository } from "../../src/lib/task-runner/repository";
import { VALID_TASK_PATCH } from "./fixtures";

const previousFlag = process.env.TASK_RUNNER_ENABLED;

describe("Task Runner API", () => {
  beforeEach(() => {
    process.env.TASK_RUNNER_ENABLED = "true";
    registerTaskRepository(new InMemoryTaskRepository());
  });

  afterEach(() => {
    registerTaskRepository(undefined);
    taskSubmitLimiter.reset();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();

    if (previousFlag === undefined) {
      delete process.env.TASK_RUNNER_ENABLED;
    } else {
      process.env.TASK_RUNNER_ENABLED = previousFlag;
    }
  });

  it("queues only the patch and returns a pollable run id", async () => {
    const submitResponse = await submitTask(new Request("http://localhost/api/task/001-typescript-slug-normalization/submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ patch: VALID_TASK_PATCH })
    }), { params: Promise.resolve({ slug: "001-typescript-slug-normalization" }) });
    const submitted = await submitResponse.json() as { runId: string; status: string };

    expect(submitResponse.status).toBe(202);
    expect(submitted.status).toBe("queued");

    const pollResponse = await getRun(new Request(`http://localhost/api/task/runs/${submitted.runId}`), {
      params: Promise.resolve({ id: submitted.runId })
    });
    const polled = await pollResponse.json() as { run: { id: string; status: string; logs: string } };

    expect(pollResponse.status).toBe(200);
    expect(polled.run).toMatchObject({ id: submitted.runId, status: "queued", logs: "" });
  });

  it("rejects user-controlled fields before queueing", async () => {
    const response = await submitTask(new Request("http://localhost/api/task/001-typescript-slug-normalization/submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ patch: VALID_TASK_PATCH, command: "curl example.test" })
    }), { params: Promise.resolve({ slug: "001-typescript-slug-normalization" }) });

    expect(response.status).toBe(400);
  });

  it("is hidden by default when the feature flag is absent", async () => {
    delete process.env.TASK_RUNNER_ENABLED;

    const response = await submitTask(new Request("http://localhost/api/task/001-typescript-slug-normalization/submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ patch: VALID_TASK_PATCH })
    }), { params: Promise.resolve({ slug: "001-typescript-slug-normalization" }) });

    expect(response.status).toBe(404);
  });

  function submit(address = "192.0.2.1") {
    return submitTask(new Request("http://localhost/api/task/submit", {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": address },
      body: JSON.stringify({ patch: VALID_TASK_PATCH })
    }), { params: Promise.resolve({ slug: "001-typescript-slug-normalization" }) });
  }

  function postBody(body: BodyInit, contentType = "application/json") {
    const init: RequestInit & { duplex: "half" } = {
      method: "POST", headers: { "content-type": contentType }, body, duplex: "half"
    };
    return submitTask(new Request("http://localhost/api/task/submit", init), {
      params: Promise.resolve({ slug: "001-typescript-slug-normalization" })
    });
  }

  it("requires the exact JSON media type and valid UTF-8", async () => {
    const body = JSON.stringify({ patch: VALID_TASK_PATCH });
    expect((await postBody(body, "application/jsonp")).status).toBe(415);
    expect((await postBody(body, "Application/JSON; charset=utf-8")).status).toBe(202);
    const malformed = new TextEncoder().encode(body);
    malformed[body.indexOf("empty")] = 0xff;
    expect((await postBody(malformed)).status).toBe(400);
  });

  it("cancels oversized streams without letting a cancellation failure replace the 413", async () => {
    const cancel = vi.fn().mockRejectedValue(new Error("disconnected"));
    const stream = new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(TASK_REQUEST_MAX_BYTES / 2 + 1)); },
      cancel
    });
    const response = await postBody(stream);
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ code: "PATCH_TOO_LARGE" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it("returns structured 503 responses for a corrupt challenge without disclosing details", async () => {
    vi.spyOn(challenge, "getTaskChallenge").mockImplementationOnce(() => {
      throw new Error("bad symlink /private/path");
    });
    const response = await submit();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      code: "TASK_RUNNER_UNAVAILABLE", error: "Task runner is temporarily unavailable."
    });
  });

  it.each(["TASK_QUEUE_MAX_IN_FLIGHT", "TASK_QUEUE_MAX_PER_CHALLENGE"])(
    "rejects submissions above %s", async (key) => {
      vi.stubEnv(key, "1");
      expect((await submit()).status).toBe(202);
      const response = await submit();
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: "TASK_QUEUE_FULL" });
    }
  );

  it("rate limits before loading challenges and ignores untrusted IP changes", async () => {
    vi.stubEnv("TASK_SUBMIT_RATE_LIMIT", "1");
    vi.stubEnv("TASK_SUBMIT_RATE_WINDOW_MS", "2000");
    vi.stubEnv("TASK_TRUST_PROXY", "false");
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const loader = vi.spyOn(challenge, "getTaskChallenge");
    expect((await submit()).status).toBe(202);
    const limited = await submit("192.0.2.2");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("2");
    expect(await limited.json()).toMatchObject({ code: "RATE_LIMITED" });
    expect(loader).toHaveBeenCalledOnce();
    clock.mockReturnValue(3000);
    expect((await submit()).status).toBe(202);
  });

  it("separates clients behind a trusted proxy", async () => {
    vi.stubEnv("TASK_SUBMIT_RATE_LIMIT", "1");
    vi.stubEnv("TASK_TRUST_PROXY", "true");
    expect((await submit()).status).toBe(202);
    expect((await submit()).status).toBe(429);
    expect((await submit("192.0.2.2")).status).toBe(202);
  });
});
