import { spawn } from "node:child_process";

export type CapturedProcessResult = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  output: string;
  durationMs: number;
  timedOut: boolean;
  outputLimitExceeded: boolean;
};

export type CapturedProcessOptions = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  input?: string;
  timeoutMs: number;
  maxOutputBytes: number;
  stdoutOnly?: boolean;
  signal?: AbortSignal;
};

export function runCapturedProcess(
  command: string,
  args: readonly string[],
  options: CapturedProcessOptions
): Promise<CapturedProcessResult> {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted();
    const startedAt = Date.now();
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: {
        PATH: options.env?.PATH ?? process.env.PATH,
        NODE_ENV: process.env.NODE_ENV,
        HOME: options.env?.HOME ?? process.env.HOME,
        LANG: "C.UTF-8",
        ...(command === "docker" && { DOCKER_HOST: options.env?.DOCKER_HOST ?? process.env.DOCKER_HOST }),
        ...(command === "git" && {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CEILING_DIRECTORIES: options.env?.GIT_CEILING_DIRECTORIES
        })
      },
      detached: process.platform !== "win32",
      shell: false,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const chunks: Buffer[] = [];
    let capturedBytes = 0;
    let timedOut = false;
    let outputLimitExceeded = false;
    let failure: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const sendSignal = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform === "win32") child.kill(signal);
        else process.kill(-child.pid, signal); // Include descendants holding pipes open.
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") failure = error as Error;
      }
    };

    const forceTerminate = () => {
      if (killTimer) return;
      sendSignal("SIGTERM");
      killTimer = setTimeout(() => sendSignal("SIGKILL"), 1000);
    };

    const abort = () => {
      failure = new Error("Process aborted.");
      forceTerminate();
    };
    options.signal?.addEventListener("abort", abort, { once: true });

    const capture = (chunk: Buffer, include = true) => {
      const previousBytes = capturedBytes;

      if (capturedBytes < options.maxOutputBytes) {
        const remaining = options.maxOutputBytes - capturedBytes;
        if (include) chunks.push(chunk.subarray(0, remaining));
        capturedBytes += Math.min(chunk.byteLength, remaining);
      }

      if (previousBytes + chunk.byteLength > options.maxOutputBytes) {
        outputLimitExceeded = true;
        forceTerminate();
      }
    };

    child.stdout.on("data", capture);
    // Even when stdout is machine-readable, count stderr against the same cap.
    child.stderr.on("data", (chunk: Buffer) => capture(chunk, !options.stdoutOnly));

    const timeout = setTimeout(() => {
      timedOut = true;
      forceTerminate();
    }, options.timeoutMs);

    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EPIPE" || error.code === "ECONNRESET" || error.code === "ERR_STREAM_DESTROYED") return;
      failure = error;
      forceTerminate();
    });

    child.once("error", (error) => {
      failure = error;
      forceTerminate();
    });

    child.once("close", (exitCode, signal) => {
      clearTimeout(timeout);
      clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", abort);
      if (killTimer && process.platform !== "win32") sendSignal("SIGKILL");
      if (failure) {
        reject(failure);
        return;
      }
      resolve({
        exitCode,
        signal,
        output: Buffer.concat(chunks).toString("utf8"),
        durationMs: Date.now() - startedAt,
        timedOut,
        outputLimitExceeded
      });
    });

    child.stdin.end(options.input);
  });
}
