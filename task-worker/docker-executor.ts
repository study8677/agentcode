import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { getTaskChallenge } from "../src/lib/task-runner/challenge";
import { buildRootlessDockerCommand } from "../src/lib/task-runner/docker-command";
import { TaskRunnerError } from "../src/lib/task-runner/errors";
import { sanitizeTaskLog } from "../src/lib/task-runner/logs";
import {
  TASK_LOG_MAX_BYTES,
  TASK_RUN_TIMEOUT_MS,
  type ClaimedTaskRun,
  type CompleteTaskRunInput,
  type TaskCheckResult
} from "../src/lib/task-runner/types";
import { validateAndApplyPatch } from "./git-patch";
import { runCapturedProcess } from "./process-runner";
import { createTaskWorkspace, prepareTaskMounts, removeTaskWorkspace, type TaskWorkspace } from "./workspace";

const RAW_OUTPUT_LIMIT_BYTES = TASK_LOG_MAX_BYTES + 64 * 1024;

export interface TaskExecutor {
  execute(run: ClaimedTaskRun, signal?: AbortSignal): Promise<CompleteTaskRunInput>;
}

function currentWorkerIdentity(): { uid: number; gid: number } {
  const uid = process.getuid?.();
  const gid = process.getgid?.();

  if (!uid || !gid) {
    throw new Error("Task worker must run as a non-root Unix user.");
  }

  return { uid, gid };
}

async function removeContainer(name: string): Promise<void> {
  // A stopped CLI can race daemon-side creation or automatic removal. Recheck once.
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await runCapturedProcess("docker", ["rm", "-f", name], {
      timeoutMs: 5000,
      maxOutputBytes: 16 * 1024
    });
    if (!result.timedOut && !result.outputLimitExceeded) {
      if (result.exitCode === 0) return;
      if (attempt === 1 && result.output.includes("No such container")) return;
    }
    if (attempt === 0) await delay(500);
  }
  throw new Error("Failed to remove task container.");
}

function skippedChecks(
  checks: readonly { id: string; kind: "public" | "hidden" }[],
  startIndex: number
): TaskCheckResult[] {
  return checks.slice(startIndex).map((check) => ({
    id: check.id,
    kind: check.kind,
    status: "skipped",
    exitCode: null,
    durationMs: 0
  }));
}

export class DockerTaskExecutor implements TaskExecutor {
  async execute(run: ClaimedTaskRun, signal?: AbortSignal): Promise<CompleteTaskRunInput> {
    const startedAt = Date.now();
    const checks: TaskCheckResult[] = [];
    const logParts: string[] = [];
    let workspace: TaskWorkspace | null = null;
    let timedOut = false;
    let outputLimitExceeded = false;

    try {
      signal?.throwIfAborted();
      const challenge = getTaskChallenge(run.challengeSlug);

      if (!challenge || challenge.version !== run.challengeVersion || challenge.manifest.image !== run.imageDigest) {
        throw new Error("Queued task challenge version is no longer available.");
      }

      const actualPatchHash = createHash("sha256").update(run.patch, "utf8").digest("hex");

      if (actualPatchHash !== run.patchHash) {
        throw new Error("Queued patch hash does not match its stored content.");
      }

      workspace = await createTaskWorkspace(challenge);

      try {
        const gitOutput = await validateAndApplyPatch(workspace.root, run.patch, challenge.manifest.editablePaths, signal);
        checks.push({ id: "patch-apply", kind: "public", status: "passed", exitCode: 0, durationMs: 0 });
        logParts.push("[patch-apply]\n", gitOutput, "\n");
      } catch (error) {
        if (!(error instanceof TaskRunnerError)) throw error;
        checks.push({ id: "patch-apply", kind: "public", status: "failed", exitCode: 1, durationMs: 0 });
        logParts.push("[patch-apply]\n", error.message, "\n");

        return this.result("rejected", checks, logParts, workspace.root, startedAt, false, false);
      }

      const identity = currentWorkerIdentity();
      await prepareTaskMounts(workspace);

      for (let index = 0; index < challenge.manifest.checks.length; index += 1) {
        const check = challenge.manifest.checks[index];
        const elapsedMs = Date.now() - startedAt;
        const remainingMs = TASK_RUN_TIMEOUT_MS - elapsedMs;

        if (remainingMs <= 0) {
          timedOut = true;
          checks.push(...skippedChecks(challenge.manifest.checks, index));
          break;
        }

        signal?.throwIfAborted();
        const containerName = `agentcode-${run.id}-${index}`;
        const dockerCommand = buildRootlessDockerCommand({
          image: challenge.manifest.image,
          workspacePath: workspace.root,
          containerName,
          argv: check.argv,
          uid: identity.uid,
          gid: identity.gid,
          timeoutMs: remainingMs,
          readOnlyMounts: check.kind === "hidden" ? [{
            source: workspace.hidden,
            destination: "/workspace/.agentcode-hidden"
          }] : []
        });
        let commandResult;
        try {
          commandResult = await runCapturedProcess(dockerCommand.command, dockerCommand.args, {
            timeoutMs: dockerCommand.timeoutMs,
            maxOutputBytes: RAW_OUTPUT_LIMIT_BYTES,
            signal
          });
          timedOut ||= commandResult.timedOut;
          outputLimitExceeded ||= commandResult.outputLimitExceeded;
        } finally {
          if (!commandResult || timedOut || outputLimitExceeded || commandResult.signal || signal?.aborted) {
            await removeContainer(containerName);
          }
        }
        // Docker reserves 125–127 for CLI and command startup failures.
        const runnerFailed = commandResult.signal !== null || commandResult.exitCode === null
          || [125, 126, 127].includes(commandResult.exitCode);
        const passed = !runnerFailed && commandResult.exitCode === 0 && !timedOut && !outputLimitExceeded;
        checks.push({
          id: check.id,
          kind: check.kind,
          status: passed ? "passed" : "failed",
          exitCode: commandResult.exitCode,
          durationMs: commandResult.durationMs
        });
        if (runnerFailed && !timedOut && !outputLimitExceeded) {
          checks.push(...skippedChecks(challenge.manifest.checks, index + 1));
          throw new Error("Task container failed.");
        }
        logParts.push(
          `[${check.id}]\n`,
          check.kind === "hidden" ? (passed ? "hidden check passed" : "hidden check failed") : commandResult.output,
          "\n"
        );

        if (!passed) {
          checks.push(...skippedChecks(challenge.manifest.checks, index + 1));
          break;
        }
      }

      const allPassed = checks.every((check) => check.status === "passed");
      const verdict = allPassed ? "accepted" : timedOut || outputLimitExceeded ? "error" : "rejected";
      return this.result(verdict, checks, logParts, workspace.root, startedAt, timedOut, outputLimitExceeded);
    } catch {
      // These logs are public. Filesystem and daemon exceptions can contain host paths.
      logParts.push("[runner-error]\nTask execution could not be completed.\n");
      return this.result("error", checks, logParts, workspace?.root ?? "", startedAt, timedOut, outputLimitExceeded);
    } finally {
      if (workspace) {
        await removeTaskWorkspace(workspace);
      }
    }
  }

  private result(
    verdict: "accepted" | "rejected" | "error",
    checks: TaskCheckResult[],
    logParts: string[],
    workspace: string,
    startedAt: number,
    timedOut: boolean,
    outputLimitExceeded: boolean
  ): CompleteTaskRunInput {
    return {
      status: verdict === "accepted" ? "success" : "failed",
      checks,
      logs: sanitizeTaskLog(logParts.join(""), { workspacePaths: workspace ? [workspace] : [] }),
      verdict,
      resourceUsage: {
        durationMs: Date.now() - startedAt,
        timedOut,
        outputLimitExceeded
      }
    };
  }
}
