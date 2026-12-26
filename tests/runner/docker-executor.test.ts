import { afterEach, expect, it, vi } from "vitest";

import { getTaskChallenge } from "../../src/lib/task-runner/challenge";
import { validateUnifiedDiff } from "../../src/lib/task-runner/patch-validator";
import { InMemoryTaskRepository } from "../../src/lib/task-runner/repository";
import { DockerTaskExecutor } from "../../task-worker/docker-executor";
import * as runner from "../../task-worker/process-runner";
import * as workspace from "../../task-worker/workspace";
import { VALID_TASK_PATCH } from "./fixtures";

afterEach(() => { vi.restoreAllMocks(); });

it.each(["timeout", "output", "abort", "delayed creation"])("awaits named Docker cleanup before workspace deletion on %s", async (reason) => {
  const challenge = getTaskChallenge("001-typescript-slug-normalization")!;
  const repository = new InMemoryTaskRepository();
  const patch = validateUnifiedDiff(VALID_TASK_PATCH, challenge.manifest.editablePaths);
  await repository.enqueue({
    challengeSlug: challenge.manifest.slug, challengeVersion: challenge.version, imageDigest: challenge.manifest.image,
    patch: VALID_TASK_PATCH, patchHash: patch.hash, patchBytes: patch.bytes
  });
  const run = (await repository.claimNext("worker"))!;
  const controller = new AbortController();
  const deleted = vi.spyOn(workspace, "removeTaskWorkspace");
  vi.spyOn(process, "getuid").mockReturnValue(1001);
  vi.spyOn(process, "getgid").mockReturnValue(1001);
  const original = runner.runCapturedProcess;
  const calls: (readonly string[])[] = [];
  let cleanupFinishedFirst = false;
  vi.spyOn(runner, "runCapturedProcess").mockImplementation(async (command, args, options) => {
    if (command !== "docker") return original(command, args, options);
    calls.push(args);
    const result = {
      exitCode: 0, signal: null, output: "", durationMs: 1, timedOut: false, outputLimitExceeded: false
    };
    if (args[0] === "rm") {
      if (reason === "delayed creation" && calls.length === 2) {
        return { ...result, exitCode: 1, output: "No such container" };
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      cleanupFinishedFirst = deleted.mock.calls.length === 0 && !options.signal?.aborted;
      return result;
    }
    if (reason === "abort") {
      controller.abort();
      options.signal?.throwIfAborted();
    }
    return { ...result, timedOut: reason === "timeout" || reason === "delayed creation", outputLimitExceeded: reason === "output" };
  });

  const result = await new DockerTaskExecutor().execute(run, controller.signal);
  expect(result.verdict).toBe("error");
  const name = "agentcode-" + run.id + "-0";
  expect(calls[0][calls[0].indexOf("--name") + 1]).toBe(name);
  expect(calls[1]).toEqual(["rm", "-f", name]);
  if (reason === "delayed creation") expect(calls[2]).toEqual(["rm", "-f", name]);
  expect(cleanupFinishedFirst).toBe(true);
  expect(deleted).toHaveBeenCalledOnce();
});
