import { afterEach, describe, expect, it, vi } from "vitest";

import { InMemoryTaskRepository } from "../../src/lib/task-runner/repository";
import type { CompleteTaskRunInput } from "../../src/lib/task-runner/types";
import type { TaskExecutor } from "../../task-worker/docker-executor";
import { TaskWorker } from "../../task-worker/worker";
import { VALID_TASK_PATCH } from "./fixtures";

const IMAGE = "node:22@sha256:b04ce4ae4e95b522112c2e5c52f781471a5cbc3b594527bcddedee9bc48c03a0";

class FakeExecutor implements TaskExecutor {
  active = 0;
  maxActive = 0;

  async execute(): Promise<CompleteTaskRunInput> {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    await Promise.resolve();
    this.active -= 1;

    return {
      status: "success",
      checks: [{ id: "fake", kind: "public", status: "passed", exitCode: 0, durationMs: 1 }],
      logs: "ok",
      verdict: "accepted",
      resourceUsage: { durationMs: 1, timedOut: false, outputLimitExceeded: false }
    };
  }
}

const input = {
  challengeSlug: "task",
  challengeVersion: "v1",
  imageDigest: IMAGE,
  patch: VALID_TASK_PATCH,
  patchHash: "hash",
  patchBytes: Buffer.byteLength(VALID_TASK_PATCH)
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("TaskWorker", () => {
  it("enforces process-local concurrency one", async () => {
    const repository = new InMemoryTaskRepository();
    const executor = new FakeExecutor();
    const worker = new TaskWorker(repository, executor, { workerId: "test-worker", pollIntervalMs: 100 });

    await repository.enqueue(input);
    await repository.enqueue(input);

    const firstPair = await Promise.all([worker.runOnce(), worker.runOnce()]);
    expect(firstPair.filter(Boolean)).toHaveLength(1);
    expect(await worker.runOnce()).toBe(true);
    expect(executor.maxActive).toBe(1);
    expect(worker.concurrency).toBe(1);
  });
});

it("backs off after polling errors and retries completion without rerunning the task", async () => {
  const repository = new InMemoryTaskRepository();
  const controller = new AbortController();
  const executor = new FakeExecutor();
  const execute = vi.spyOn(executor, "execute");
  const worker = new TaskWorker(repository, executor, { workerId: "test", pollIntervalMs: 100 });
  const { id } = await repository.enqueue(input);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(repository, "claimNext")
    .mockRejectedValueOnce(new Error("private database details"))
    .mockRejectedValueOnce(new Error("still down"));
  const complete = repository.complete.bind(repository);
  const persist = vi.spyOn(repository, "complete")
    .mockRejectedValueOnce(new Error("transient write error"))
    .mockImplementationOnce(async (...args) => {
      await complete(...args);
      controller.abort();
    });

  await worker.start(controller.signal);
  expect(stderr.mock.calls.map(([line]) => line)).toEqual([
    "Task queue operation failed. Retrying in 100 ms.\n",
    "Task queue operation failed. Retrying in 200 ms.\n"
  ]);
  expect(execute).toHaveBeenCalledOnce();
  expect(persist).toHaveBeenCalledTimes(2);
  expect(await repository.findRun(id)).toMatchObject({ status: "success" });
});

it("expires stale runs while polling an empty queue and refuses late completion", async () => {
  vi.useFakeTimers();
  vi.stubEnv("TASK_RUN_STALE_MS", "400000");
  const repository = new InMemoryTaskRepository();
  const { id } = await repository.enqueue(input);
  await repository.claimNext("crashed");
  vi.advanceTimersByTime(399999);
  expect(await repository.claimNext("other")).toBeNull();
  expect(await repository.findRun(id)).toMatchObject({ status: "running" });
  vi.advanceTimersByTime(2);
  expect(await repository.claimNext("other")).toBeNull();
  expect(await repository.findRun(id)).toMatchObject({
    status: "failed", verdict: "error", finishedAt: expect.any(Date)
  });
  await expect(repository.complete(id, "crashed", await new FakeExecutor().execute())).rejects.toThrow(/lease/);
});

it("counts running jobs, scopes challenge quotas and releases completed slots", async () => {
  vi.stubEnv("TASK_QUEUE_MAX_IN_FLIGHT", "2");
  vi.stubEnv("TASK_QUEUE_MAX_PER_CHALLENGE", "1");
  const repository = new InMemoryTaskRepository();
  const { id } = await repository.enqueue(input);
  await repository.claimNext("test");
  await expect(repository.enqueue(input)).rejects.toMatchObject({ code: "TASK_QUEUE_FULL" });
  await repository.enqueue({ ...input, challengeSlug: "second" });
  await expect(repository.enqueue({ ...input, challengeSlug: "third" })).rejects.toMatchObject({ status: 503 });
  await repository.complete(id, "test", await new FakeExecutor().execute());
  expect((await repository.enqueue(input)).status).toBe("queued");
});
