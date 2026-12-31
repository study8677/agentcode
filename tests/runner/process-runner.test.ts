import { afterEach, describe, expect, it, vi } from "vitest";

import { runCapturedProcess } from "../../task-worker/process-runner";

const options = { timeoutMs: 3000, maxOutputBytes: 4096 };

afterEach(() => vi.unstubAllEnvs());

describe("runCapturedProcess", () => {
  it("survives an early stdin close with a large pending write", async () => {
    const result = await runCapturedProcess(process.execPath, ["-e", "process.exit(7)"], {
      ...options, input: "x".repeat(2 * 1024 * 1024)
    });
    expect(result.exitCode).toBe(7);
  });

  it.each([true, false])("filters worker secrets with explicit environment %s", async (explicit) => {
    vi.stubEnv("DATABASE_URL", "sensitive");
    vi.stubEnv("AUTH_SECRET", "private");
    const result = await runCapturedProcess(process.execPath, ["-e",
      "require('fs').writeSync(1, JSON.stringify(process.env))"
    ], { ...options, env: explicit ? process.env : undefined });
    expect(result.output).not.toMatch(/DATABASE_URL|AUTH_SECRET/);
    expect(result.output).toContain("PATH");
  });

  it("sends SIGTERM on timeout", async () => {
    const result = await runCapturedProcess(process.execPath, ["-e", "setInterval(() => {}, 500)"], {
      ...options, timeoutMs: 400
    });
    expect(result).toMatchObject({ timedOut: true, signal: "SIGTERM" });
  });

  it.runIf(process.platform !== "win32")("escalates to SIGKILL if SIGTERM is ignored", async () => {
    const result = await runCapturedProcess(process.execPath, ["-e",
      'process.on("SIGTERM", () => require("fs").writeSync(1, "term")); setInterval(() => {}, 500)'
    ], { ...options, timeoutMs: 700 });
    expect(result).toMatchObject({ timedOut: true, signal: "SIGKILL", output: "term" });
  });

  it("keeps diagnostics out of machine-readable stdout while bounding both streams", async () => {
    const args = ["-e", 'const fs = require("fs"); fs.writeSync(2, "warning"); fs.writeSync(1, "[]")'];
    const result = await runCapturedProcess(process.execPath, args, { ...options, stdoutOnly: true });
    expect(result.output).toBe("[]");
    const limited = await runCapturedProcess(process.execPath, args, { ...options, stdoutOnly: true, maxOutputBytes: 8 });
    expect(limited.outputLimitExceeded).toBe(true);
  });

  it("aborts a running process and rejects after shutdown", async () => {
    const controller = new AbortController();
    const pending = runCapturedProcess(process.execPath, ["-e", "setInterval(() => {}, 500)"], {
      ...options, signal: controller.signal
    });
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
  });

  it("bounds captured output and terminates promptly", async () => {
    const result = await runCapturedProcess(process.execPath, ["-e",
      'require("fs").writeSync(1, "x".repeat(8192)); setInterval(() => {}, 500)'
    ], options);
    expect(result.outputLimitExceeded).toBe(true);
    expect(result.output).toHaveLength(options.maxOutputBytes);
    expect(result.timedOut).toBe(false);
  });
});
