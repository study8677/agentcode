import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { TaskRunnerError } from "../src/lib/task-runner/errors";
import { assertEditablePath, gitPatchText, validateUnifiedDiff } from "../src/lib/task-runner/patch-validator";
import { runCapturedProcess } from "./process-runner";

async function gitApply(workspace: string, patch: string, flags: string[], signal?: AbortSignal): Promise<string> {
  const args = [
    "-c", "core.symlinks=false",
    "-c", "protocol.file.allow=never",
    "apply", ...flags, "--whitespace=error-all", "-"
  ];
  const result = await runCapturedProcess("git", args, {
    cwd: workspace,
    env: { GIT_CEILING_DIRECTORIES: path.dirname(workspace) },
    input: patch,
    signal,
    timeoutMs: 10_000,
    maxOutputBytes: 128 * 1024
  });

  if (result.signal || result.timedOut || result.outputLimitExceeded) {
    throw new Error("Git did not finish applying the patch.");
  }
  if (result.exitCode !== 0) {
    throw new TaskRunnerError("INVALID_PATCH", result.output.trim() || "git apply rejected the patch", 422);
  }

  return result.output;
}

async function snapshot(root: string, editable: Set<string>): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  async function visit(relative: string): Promise<void> {
    if (path.basename(relative).toLowerCase() === ".git") throw new Error("Unexpected Git metadata.");
    const absolute = path.join(root, relative);
    const stat = await lstat(absolute);
    if (stat.isSymbolicLink()) throw new Error("Workspace contains a symlink.");
    if (stat.isDirectory()) {
      entries.set(relative, "directory");
      for (const name of await readdir(absolute)) {
        // Git and the manifest always use POSIX separators, including on Windows.
        await visit(path.posix.join(relative, name));
      }
    } else if (stat.isFile() && stat.nlink === 1) {
      if (editable.has(relative) && (stat.mode & 0o7111)) throw new Error("Unsafe file mode.");
      const hash = createHash("sha256").update(await readFile(absolute)).digest("hex");
      entries.set(relative, stat.mode + ":" + hash);
    } else {
      throw new Error("Workspace contains a non-regular or linked file.");
    }
  }
  await visit("");
  return entries;
}

export async function validateAndApplyPatch(
  workspace: string,
  patch: string,
  allowedPaths: readonly string[],
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted();
  const { paths } = validateUnifiedDiff(patch, allowedPaths);
  const text = gitPatchText(patch);
  const editable = new Set(paths);
  const before = await snapshot(workspace, editable);

  // -z keeps paths literal. Reject binary counts, diagnostics, and any disagreement with our parser.
  const stats = await gitApply(workspace, text, ["--numstat", "-z"], signal);
  const records = stats.split("\0");
  if (records.pop() !== "" || records.length !== paths.length) {
    throw new Error("Unexpected git apply --numstat output.");
  }
  const expected = new Set(paths);
  for (const record of records) {
    const match = /^\d+\t\d+\t(.+)$/.exec(record);
    if (!match || !expected.delete(match[1])) throw new Error("Binary or unexpected Git patch path.");
    assertEditablePath(match[1], allowedPaths);
  }

  const checked = await gitApply(workspace, text, ["--check"], signal);
  const applied = await gitApply(workspace, text, [], signal);
  const after = await snapshot(workspace, editable);
  for (const file of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(file) === after.get(file) || editable.has(file)) continue;
    // Git can create or prune parent directories when adding/deleting files.
    const directoryChanged = (!before.has(file) && after.get(file) === "directory")
      || (!after.has(file) && before.get(file) === "directory");
    if (directoryChanged && paths.some((p) => p.startsWith(file + "/"))) continue;
    throw new Error("Patch changed an unexpected workspace entry.");
  }

  return [checked, applied].filter(Boolean).join("\n");
}
