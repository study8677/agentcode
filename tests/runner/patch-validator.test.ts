import { describe, expect, it } from "vitest";

import { TaskRunnerError } from "../../src/lib/task-runner/errors";
import { validateUnifiedDiff } from "../../src/lib/task-runner/patch-validator";
import { TASK_PATCH_MAX_BYTES } from "../../src/lib/task-runner/types";
import { VALID_TASK_PATCH } from "./fixtures";

function expectPatchError(patch: string, code: string): void {
  try {
    validateUnifiedDiff(patch, ["src/slug.ts"]);
    throw new Error("Expected patch validation to fail.");
  } catch (error) {
    expect(error).toBeInstanceOf(TaskRunnerError);
    expect((error as TaskRunnerError).code).toBe(code);
  }
}

describe("validateUnifiedDiff", () => {
  it("accepts a canonical allowlisted text patch", () => {
    const result = validateUnifiedDiff(VALID_TASK_PATCH, ["src/slug.ts"]);

    expect(result.paths).toEqual(["src/slug.ts"]);
    expect(result.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.bytes).toBe(Buffer.byteLength(VALID_TASK_PATCH));
  });

  it("rejects patches larger than 256 KiB", () => {
    expectPatchError("x".repeat(TASK_PATCH_MAX_BYTES + 1), "PATCH_TOO_LARGE");
  });

  it("rejects traversal paths", () => {
    expectPatchError(`diff --git a/../../etc/passwd b/../../etc/passwd
--- a/../../etc/passwd
+++ b/../../etc/passwd
@@ -1 +1 @@
-old
+new
`, "UNSAFE_PATCH");
  });

  it("rejects paths outside the manifest allowlist", () => {
    expectPatchError(`diff --git a/tests/slug.test.ts b/tests/slug.test.ts
--- a/tests/slug.test.ts
+++ b/tests/slug.test.ts
@@ -1 +1 @@
-old
+new
`, "UNSAFE_PATCH");
  });

  it("rejects binary patches", () => {
    expectPatchError(`diff --git a/src/slug.ts b/src/slug.ts
GIT binary patch
literal 3
abc
`, "UNSAFE_PATCH");
  });

  it("rejects symlink modes", () => {
    expectPatchError(`diff --git a/src/slug.ts b/src/slug.ts
old mode 100644
new mode 120000
--- a/src/slug.ts
+++ b/src/slug.ts
@@ -1 +1 @@
-old
+target
`, "UNSAFE_PATCH");
  });

  it("rejects submodule modes", () => {
    expectPatchError(`diff --git a/src/slug.ts b/src/slug.ts
old mode 100644
new mode 160000
--- a/src/slug.ts
+++ b/src/slug.ts
@@ -1 +1 @@
-old
+Subproject commit abc
`, "UNSAFE_PATCH");
  });
});

const header = "diff --git a/src/slug.ts b/src/slug.ts\n";
const files = "--- a/src/slug.ts\n+++ b/src/slug.ts\n";
const body = "@@ -1 +1 @@\n-old\n+new\n";

describe("strict patch grammar", () => {
  it("tracks context, implicit counts, zero ranges, header-like content and newline markers", () => {
    const patch = header + "index abcd..1234 100644\n" + files
      + "@@ -1,2 +1,2 @@ context\n same\n--- old\n+++ new\n"
      + "@@ -8,0 +9 @@\n+added\n"
      + "@@ -10 +11 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n";
    expect(validateUnifiedDiff(patch, ["src/*"]).paths).toEqual(["src/slug.ts"]);
  });

  it("permits regular creations and deletions with matching /dev/null headers", () => {
    const add = header + "new file mode 100644\n--- /dev/null\n+++ b/src/slug.ts\n@@ -0,0 +1 @@\n+new\n";
    const del = "diff --git a/src/b b/src/b\ndeleted file mode 100644\n--- a/src/b\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n";
    expect(validateUnifiedDiff(add + del, ["src/**"]).paths).toEqual(["src/b", "src/slug.ts"]);
  });

  it.each([
    "@@ -2,2 +1 @@\n-old\n+new\n",
    "@@ -1 +1 @@\n-a\n-b\n+c\n",
    "@@ -1 +1 @@\n-a\n+b\n+c\n",
    "@@ -0,0 +0,0 @@\n", "@@ -1 +1 @@\n\\ No newline at end of file\n-a\n+b\n",
    "@@ -1 +1 @@\n-a\n?oops\n+b\n", "@@ -1 +1 @@\n-a\n+bad\0\n",
    "@@ -1 +1 @@\n-a\n+bad\u001b\n", "@@ -1 +1 @@\n-a\n+bare\rreturn\n"
  ])("rejects malformed hunks %#", (hunk) => {
    expect(() => validateUnifiedDiff(header + files + hunk, ["src/slug.ts"])).toThrow(TaskRunnerError);
  });

  it.each(["tests/slug.test.ts", "package.json", "src/slug.ts"])("rejects trailing traditional headers for %s", (file) => {
    const traditional = `--- a/${file}\n+++ b/${file}\n` + body;
    expectPatchError(VALID_TASK_PATCH + traditional, "UNSAFE_PATCH");
    expectPatchError(header + files + traditional + body, "UNSAFE_PATCH");
  });

  it.each(["0120000", "120000", "120755", "120000 ", "100755", "160000", "100644 ", "0100644", "100644\t"])(
    "allows no mode variants (%s)", (mode) => {
      for (const prefix of ["new file mode", "deleted file mode", "old mode", "new mode", "index abc..def"]) {
        expectPatchError(header + prefix + " " + mode + "\n" + files + body, "UNSAFE_PATCH");
      }
    }
  );

  it.each(["GIT binary patch", "Binary files a and b differ", "rename from a", "copy to b", "literal 3"])(
    "rejects unsupported metadata %s", (metadata) => {
      expectPatchError(header + metadata + "\n" + files + body, "UNSAFE_PATCH");
    }
  );

  it.each(["/etc/file", "C:/file", "C:file", "src/../file", "src/./file", "src/\tfile", "src/a\u007f",
    "src/.git/config", "src/nul.ts", "src/a:stream", "src/.git./config", "src/Com1"])(
    "rejects unsafe paths even with a matching allowlist %#", (file) => {
      const patch = VALID_TASK_PATCH.replaceAll("src/slug.ts", file);
      expect(() => validateUnifiedDiff(patch, [file])).toThrow(TaskRunnerError);
    }
  );
});
