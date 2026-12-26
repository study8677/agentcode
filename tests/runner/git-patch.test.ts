import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as validator from "../../src/lib/task-runner/patch-validator";
import { validateAndApplyPatch } from "../../task-worker/git-patch";
import * as runner from "../../task-worker/process-runner";

const patch = "diff --git a/src/a b/src/a\n--- a/src/a\n+++ b/src/a\n@@ -1 +1 @@\n-old\n+new\n";
let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "task-git-test-"));
  await mkdir(path.join(root, "src"));
  await writeFile(path.join(root, "src/a"), "old\n");
  await writeFile(path.join(root, "protected"), "original\n");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("Git patch application", () => {
  it("runs real numstat, check and apply for an editable file", async () => {
    const spy = vi.spyOn(runner, "runCapturedProcess");
    await validateAndApplyPatch(root, patch, ["src/*"]);
    expect(spy.mock.calls[0][1]).toContain("--numstat");
    expect(spy.mock.calls[1][1]).toContain("--check");
    expect(await readFile(path.join(root, "src/a"), "utf8")).toBe("new\n");
    expect(await readFile(path.join(root, "protected"), "utf8")).toBe("original\n");
  });

  it("rejects Git's additional path even if the first parser misses it", async () => {
    const validated = validator.validateUnifiedDiff(patch, ["src/a"]);
    vi.spyOn(validator, "validateUnifiedDiff").mockReturnValueOnce(validated);
    const extra = "--- a/protected\n+++ b/protected\n@@ -1 +1 @@\n-original\n+changed\n";
    await expect(validateAndApplyPatch(root, patch + extra, ["src/a"])).rejects.toThrow(/numstat/);
    expect(await readFile(path.join(root, "protected"), "utf8")).toBe("original\n");
    expect(await readFile(path.join(root, "src/a"), "utf8")).toBe("old\n");
  });

  it("rejects binary numstat records", async () => {
    vi.spyOn(runner, "runCapturedProcess").mockResolvedValueOnce({
      exitCode: 0, output: "-\t-\tsrc/a\0", signal: null, durationMs: 1, timedOut: false, outputLimitExceeded: false
    });
    await expect(validateAndApplyPatch(root, patch, ["src/a"])).rejects.toThrow(/Binary/);
  });

  it("rejects a symlink before calling git", async () => {
    await symlink("src", path.join(root, "link"));
    const spy = vi.spyOn(runner, "runCapturedProcess");
    await expect(validateAndApplyPatch(root, patch.replaceAll("src/", "link/"), ["link/a"])).rejects.toThrow(/symlink/);
    expect(spy).not.toHaveBeenCalled();
  });

  it.each(["symlink", "modified file"])("detects an unexpected %s after applying", async (change) => {
    const original = runner.runCapturedProcess;
    vi.spyOn(runner, "runCapturedProcess").mockImplementation(async (...args) => {
      const result = await original(...args);
      if (!args[1].includes("--numstat") && !args[1].includes("--check")) {
        if (change === "symlink") await symlink("src/a", path.join(root, "link"));
        else await writeFile(path.join(root, "protected"), "changed\n");
      }
      return result;
    });
    await expect(validateAndApplyPatch(root, patch, ["src/a"])).rejects.toThrow(/symlink|unexpected workspace/);
  });
});
