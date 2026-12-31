import { chmod, readdir, stat } from "node:fs/promises";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { getTaskChallenge } from "../../src/lib/task-runner/challenge";
import { validateUnifiedDiff } from "../../src/lib/task-runner/patch-validator";
import { InMemoryTaskRepository } from "../../src/lib/task-runner/repository";
import { DockerTaskExecutor } from "../../task-worker/docker-executor";
import * as runner from "../../task-worker/process-runner";
import * as workspace from "../../task-worker/workspace";
import { VALID_TASK_PATCH } from "./fixtures";

afterEach(() => { vi.restoreAllMocks(); });

// The Docker executor requires POSIX identities, mount paths and file modes.
const unixTest = it.runIf(process.platform !== "win32");

async function claimRun() {
  const challenge = getTaskChallenge("001-typescript-slug-normalization")!;
  const repository = new InMemoryTaskRepository();
  const patch = validateUnifiedDiff(VALID_TASK_PATCH, challenge.manifest.editablePaths);
  await repository.enqueue({
    challengeSlug: challenge.manifest.slug, challengeVersion: challenge.version, imageDigest: challenge.manifest.image,
    patch: VALID_TASK_PATCH, patchHash: patch.hash, patchBytes: patch.bytes
  });
  vi.spyOn(process, "getuid").mockReturnValue(1001);
  vi.spyOn(process, "getgid").mockReturnValue(1001);
  return (await repository.claimNext("worker"))!;
}

const success = {
  exitCode: 0, signal: null, output: "", durationMs: 1, timedOut: false, outputLimitExceeded: false
};

unixTest.each(["timeout", "output", "abort", "delayed creation"])("awaits named Docker cleanup before workspace deletion on %s", async (reason) => {
  const run = await claimRun();
  const controller = new AbortController();
  const deleted = vi.spyOn(workspace, "removeTaskWorkspace");
  const original = runner.runCapturedProcess;
  const calls: (readonly string[])[] = [];
  let cleanupFinishedFirst = false;
  vi.spyOn(runner, "runCapturedProcess").mockImplementation(async (command, args, options) => {
    if (command !== "docker") return original(command, args, options);
    calls.push(args);
    const result = success;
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

unixTest("keeps the host parent private and both read-only binds accessible to the mapped container user", async () => {
  const run = await claimRun();
  const create = workspace.createTaskWorkspace;
  const original = runner.runCapturedProcess;
  const modes = new Map<string, number>();
  const calls: (readonly string[])[] = [];
  let mount: workspace.TaskWorkspace;
  vi.spyOn(workspace, "createTaskWorkspace").mockImplementation(async (challenge) => {
    mount = await create(challenge);
    await chmod(path.join(mount.hidden, "slug.hidden.test.ts"), 0o600);
    return mount;
  });
  vi.spyOn(runner, "runCapturedProcess").mockImplementation(async (command, args, options) => {
    if (command !== "docker") return original(command, args, options);
    calls.push(args);
    for (const file of ["", "workspace", "workspace/src", "workspace/src/slug.ts", "hidden", "hidden/slug.hidden.test.ts"]) {
      modes.set(file, (await stat(path.join(mount.parent, file))).mode & 0o777);
    }
    if ((await readdir(path.join(mount.root, ".agentcode-hidden"))).length) throw new Error("Mount point must be empty");
    return { ...success, output: calls.length === 1 ? "public output" : "hidden details" };
  });

  const result = await new DockerTaskExecutor().execute(run);
  expect(result.verdict).toBe("accepted");
  expect(modes.get("")).toBe(0o700);
  for (const [name, mode] of modes) {
    if (name) expect(mode).toBe(name.endsWith(".ts") ? 0o644 : 0o755);
  }
  expect(calls).toHaveLength(2);
  expect(calls[0].join(" ")).not.toContain(".agentcode-hidden");
  expect(calls[1]).toContainEqual(expect.stringContaining("dst=/workspace/.agentcode-hidden,readonly"));
  expect(calls[0]).toContainEqual(expect.stringMatching(/^\/workspace\/\.cache:.*mode=0700,uid=1001,gid=1001$/));
  expect(result.logs).toContain("public output");
  expect(result.logs).not.toContain("hidden details");
});

unixTest.each([125, 126, 127])("distinguishes Docker failure %i from a rejected submission", async (exitCode) => {
  const run = await claimRun();
  const original = runner.runCapturedProcess;
  vi.spyOn(runner, "runCapturedProcess").mockImplementation(async (command, args, options) => {
    if (command !== "docker") return original(command, args, options);
    return { ...success, exitCode, output: "daemon failure at /private/path" };
  });
  const result = await new DockerTaskExecutor().execute(run);
  expect(result.verdict).toBe("error");
  expect(result.checks.map((check) => check.status)).toEqual(["passed", "failed", "skipped"]);
  expect(result.logs).not.toContain("/private");
});

unixTest("does not blame a submission or publish host details when Git cannot start", async () => {
  const run = await claimRun();
  vi.spyOn(runner, "runCapturedProcess").mockRejectedValue(new Error("ENOENT /private/git path"));
  const result = await new DockerTaskExecutor().execute(run);
  expect(result.verdict).toBe("error");
  expect(result.logs).not.toContain("/private");
});
