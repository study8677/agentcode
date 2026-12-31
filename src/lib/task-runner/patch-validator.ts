import { createHash } from "node:crypto";
import path from "node:path";

import { TaskRunnerError } from "./errors";
import { TASK_PATCH_MAX_BYTES } from "./types";

const MAX_PATCH_FILES = 20;
const MAX_PATCH_LINE_BYTES = 64 * 1024;

export type ValidatedPatch = {
  bytes: number;
  hash: string;
  paths: string[];
};

function invalidPatch(message: string, code: "INVALID_PATCH" | "UNSAFE_PATCH" = "INVALID_PATCH"): never {
  throw new TaskRunnerError(code, message, 422);
}

function pathMatches(pattern: string, candidate: string): boolean {
  if (pattern.endsWith("/**")) {
    const prefix = pattern.slice(0, -3);
    return candidate === prefix || candidate.startsWith(`${prefix}/`);
  }

  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -2);
    const remainder = candidate.startsWith(`${prefix}/`) ? candidate.slice(prefix.length + 1) : "";
    return Boolean(remainder) && !remainder.includes("/");
  }

  return candidate === pattern;
}

export function assertEditablePath(candidate: string, editablePaths: readonly string[]): void {
  const components = candidate.toLowerCase().split("/");
  if (
    !candidate || /[\s":<>|?*\\\p{Cc}]/u.test(candidate)
    || path.win32.isAbsolute(candidate)
    || components.some((part) => ["", ".", "..", ".git", ".gitmodules"].includes(part))
    || components.some((part) => part.endsWith(".") || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/.test(part))
    || path.posix.normalize(candidate) !== candidate
    || !editablePaths.some((pattern) => pathMatches(pattern, candidate))
  ) {
    invalidPatch("Unsafe path or path outside the challenge allowlist.", "UNSAFE_PATCH");
  }
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;
const NO_NEWLINE = "\\ No newline at end of file";

function readHunk(lines: string[], cursor: number): number {
  const match = HUNK_HEADER.exec(lines[cursor++]);
  if (!match || match.slice(1).some((n) => n !== undefined && Number(n) > 2_147_483_647)) {
    invalidPatch("Invalid hunk header.");
  }
  let oldRemaining = Number(match[2] ?? 1);
  let newRemaining = Number(match[4] ?? 1);
  let changed = false;

  while (oldRemaining || newRemaining) {
    switch (lines[cursor++]?.[0]) {
      case " ":
        oldRemaining--;
        newRemaining--;
        break;
      case "-":
        oldRemaining--;
        changed = true;
        break;
      case "+":
        newRemaining--;
        changed = true;
        break;
      default:
        invalidPatch("Incomplete or malformed hunk body.");
    }
    if (oldRemaining < 0 || newRemaining < 0) invalidPatch("Hunk exceeds its declared line counts.");
    if (lines[cursor] === NO_NEWLINE) cursor++;
  }
  if (!changed) invalidPatch("A hunk must contain changes.");
  return cursor;
}

export function gitPatchText(patch: string): string {
  // Normalize transport line endings, retaining lone CRs for validation.
  const text = patch.replaceAll("\r\n", "\n");
  return text.endsWith("\n") ? text : text + "\n";
}

export function validateUnifiedDiff(patch: string, editablePaths: readonly string[]): ValidatedPatch {
  const bytes = Buffer.byteLength(patch, "utf8");

  if (bytes > TASK_PATCH_MAX_BYTES) {
    throw new TaskRunnerError("PATCH_TOO_LARGE", "Patch exceeds the 256 KiB limit.", 413);
  }

  if (!patch.trim()) {
    invalidPatch("Patch cannot be empty.");
  }

  const text = gitPatchText(patch);
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cs}]/u.test(text)) {
    invalidPatch("Control characters and binary patches are forbidden.", "UNSAFE_PATCH");
  }

  if (editablePaths.length === 0) {
    throw new Error("Task challenge must declare at least one editable path.");
  }

  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.some((line) => Buffer.byteLength(line) > MAX_PATCH_LINE_BYTES)) {
    invalidPatch("Patch contains an excessively long line.", "UNSAFE_PATCH");
  }

  const touchedPaths = new Set<string>();
  let cursor = 0;
  while (cursor < lines.length) {
    const header = /^diff --git a\/(\S+) b\/(\S+)$/.exec(lines[cursor++]);
    if (!header || header[1] !== header[2]) {
      invalidPatch("Expected a canonical diff --git section without renames.", "UNSAFE_PATCH");
    }
    const file = header[1];
    assertEditablePath(file, editablePaths);
    if (touchedPaths.has(file) || touchedPaths.size >= MAX_PATCH_FILES) {
      invalidPatch("Too many files or duplicate patch section.", "UNSAFE_PATCH");
    }
    touchedPaths.add(file);

    let oldFile = "a/" + file;
    let newFile = "b/" + file;
    if (lines[cursor] === "new file mode 100644") {
      oldFile = "/dev/null";
      cursor++;
    } else if (lines[cursor] === "deleted file mode 100644") {
      newFile = "/dev/null";
      cursor++;
    } else if (lines[cursor] === "old mode 100644" && lines[cursor + 1] === "new mode 100644") {
      cursor += 2;
    }
    if (/^index [a-f0-9]{1,64}\.\.[a-f0-9]{1,64}(?: 100644)?$/.test(lines[cursor])) cursor++;

    if (lines[cursor++] !== "--- " + oldFile || lines[cursor++] !== "+++ " + newFile) {
      invalidPatch("Unsupported metadata, file mode, or mismatched file headers.", "UNSAFE_PATCH");
    }
    if (lines[cursor]?.startsWith("--- ") || lines[cursor]?.startsWith("+++ ")) {
      invalidPatch("Duplicate file headers are forbidden.", "UNSAFE_PATCH");
    }
    do {
      cursor = readHunk(lines, cursor);
    } while (lines[cursor]?.startsWith("@@ "));
  }

  return {
    bytes,
    hash: createHash("sha256").update(patch, "utf8").digest("hex"),
    paths: [...touchedPaths].sort()
  };
}
