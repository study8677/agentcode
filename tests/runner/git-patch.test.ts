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
  it.each([patch.replaceAll("\n", "\r\n"), patch.trimEnd()])("applies pasted text with normalized endings (case %#)", async (input) => {
    expect(validator.validateUnifiedDiff(input, ["src/a"]).bytes).toBe(Buffer.byteLength(input));
    await validateAndApplyPatch(root, input, ["src/a"]);
    expect(await readFile(path.join(root, "src/a"), "utf8")).toBe("new\n");
  });

  it("checks nested creations and deletions against POSIX manifest paths", async () => {
    const add = "diff --git a/src/b/c b/src/b/c\nnew file mode 100644\n--- /dev/null\n+++ b/src/b/c\n@@ -0,0 +1 @@\n+new\n";
    const del = "diff --git a/src/b/c b/src/b/c\ndeleted file mode 100644\n--- a/src/b/c\n+++ /dev/null\n@@ -1 +0,0 @@\n-new\n";
    await validateAndApplyPatch(root, add, ["src/**"]);
    const file = path.join(root, "src/b/c");
    expect(await readFile(file, "utf8")).toBe("new\n");
    await validateAndApplyPatch(root, del, ["src/**"]);
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("stops before checking or applying if shutdown occurs during numstat", async () => {
    const controller = new AbortController();
    const original = runner.runCapturedProcess;
    vi.spyOn(runner, "runCapturedProcess").mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      controller.abort();
      return result;
    });
    await expect(validateAndApplyPatch(root, patch, ["src/a"], controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(await readFile(path.join(root, "src/a"), "utf8")).toBe("old\n");
  });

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
    await symlink(path.join(root, "src"), path.join(root, "link"), "junction");
    const spy = vi.spyOn(runner, "runCapturedProcess");
    await expect(validateAndApplyPatch(root, patch.replaceAll("src/", "link/"), ["link/a"])).rejects.toThrow(/symlink/);
    expect(spy).not.toHaveBeenCalled();
  });

  it.each(["symlink", "modified file"])("detects an unexpected %s after applying", async (change) => {
    const original = runner.runCapturedProcess;
    vi.spyOn(runner, "runCapturedProcess").mockImplementation(async (...args) => {
      const result = await original(...args);
      if (!args[1].includes("--numstat") && !args[1].includes("--check")) {
        if (change === "symlink") await symlink(path.join(root, "src"), path.join(root, "link"), "junction");
        else await writeFile(path.join(root, "protected"), "changed\n");
      }
      return result;
    });
    await expect(validateAndApplyPatch(root, patch, ["src/a"])).rejects.toThrow(/symlink|unexpected workspace/);
  });
});
