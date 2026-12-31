import { access } from "node:fs/promises";

import { assertPinnedImage } from "../src/lib/task-runner/docker-command";
import { isTaskRunnerEnabled } from "../src/lib/task-runner/feature";
import { runCapturedProcess } from "./process-runner";

const PREFLIGHT_TIMEOUT_MS = 10_000;
const PREFLIGHT_OUTPUT_BYTES = 64 * 1024;

async function runDockerPreflight(args: string[]): Promise<string> {
  const result = await runCapturedProcess("docker", args, {
    timeoutMs: PREFLIGHT_TIMEOUT_MS,
    stdoutOnly: true,
    maxOutputBytes: PREFLIGHT_OUTPUT_BYTES
  });

  if (result.exitCode !== 0 || result.timedOut || result.outputLimitExceeded) {
    throw new Error("Rootless Docker preflight command failed.");
  }

  return result.output;
}

export async function assertWorkerPreflight(image: string): Promise<void> {
  if (!isTaskRunnerEnabled()) {
    throw new Error("TASK_RUNNER_ENABLED must be true before the worker starts.");
  }

  if (process.platform !== "linux") {
    throw new Error("Production task worker is supported only on Linux.");
  }

  const uid = process.getuid?.();
  const gid = process.getgid?.();

  if (!uid || !gid) {
    throw new Error("Task worker must run as a dedicated non-root user.");
  }

  await access("/sys/fs/cgroup/cgroup.controllers");
  assertPinnedImage(image);

  const output = await runDockerPreflight(["info", "--format", "{{json .SecurityOptions}}"]);
  const securityOptions: unknown = JSON.parse(output);

  if (!Array.isArray(securityOptions) || !securityOptions.includes("name=rootless")) {
    throw new Error("Docker daemon is not running in rootless mode.");
  }

  await runDockerPreflight(["image", "inspect", image, "--format", "{{.Id}}"]);
}
