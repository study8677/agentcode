import { describe, expect, it } from "vitest";

import { sanitizeTaskLog } from "../../src/lib/task-runner/logs";
import { TASK_LOG_MAX_BYTES } from "../../src/lib/task-runner/types";

describe("sanitizeTaskLog", () => {
  it("redacts credentials, bearer tokens, ANSI codes, and workspace paths", () => {
    const output = sanitizeTaskLog(
      "\u001b[31mTOKEN=top-secret Bearer abc.def.ghi https://alice:password@example.test /tmp/agentcode-task-123/file\u001b[0m",
      { workspacePaths: ["/tmp/agentcode-task-123"], secrets: ["top-secret"] }
    );

    expect(output).not.toContain("top-secret");
    expect(output).not.toContain("abc.def.ghi");
    expect(output).not.toContain("alice:password");
    expect(output).not.toContain("\u001b");
    expect(output).toContain("[workspace]/file");
  });

  it("caps UTF-8 output at one MiB including the marker", () => {
    const output = sanitizeTaskLog("测".repeat(TASK_LOG_MAX_BYTES));

    expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(TASK_LOG_MAX_BYTES);
    expect(output).toContain("[log truncated at 1 MiB]");
  });
});

it("redacts quoted values, JSON keys and escaped quotes", () => {
  const output = sanitizeTaskLog(`{"token": "private value", "API_KEY":"a\\"secret"} password='hidden words' DSN=opaque`);
  expect(output).not.toMatch(/private|value|secret|hidden|words|opaque/);
  expect(output.match(/\[REDACTED\]/g)).toHaveLength(4);
});

it.each(["postgres", "postgresql", "redis", "rediss", "amqp", "mongodb", "mongodb+srv", "mysql"])(
  "removes %s URL credentials", (scheme) => {
    expect(sanitizeTaskLog(`${scheme}://user:private@server/db`)).toBe(`${scheme}://[REDACTED]@server/db`);
  }
);

it("never exceeds a custom byte budget or splits a UTF-8 character", () => {
  for (let maxBytes = 0; maxBytes < 120; maxBytes++) {
    const output = sanitizeTaskLog("测🌱".repeat(50), { maxBytes });
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(maxBytes);
    expect(output).not.toContain("\uFFFD");
    expect(output).not.toContain("1 MiB");
  }
});

it("removes NULs before redaction and database persistence", () => {
  expect(sanitizeTaskLog("to\0ken=private\0")).toBe("token=[REDACTED]");
});
