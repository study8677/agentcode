import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getTaskChallenge } from "../../src/lib/task-runner/challenge";
import { assertWorkerPreflight } from "../../task-worker/preflight";
import { runCapturedProcess } from "../../task-worker/process-runner";

vi.mock("node:fs/promises", () => ({ access: vi.fn() }));
vi.mock("../../task-worker/process-runner", () => ({ runCapturedProcess: vi.fn() }));

const image = getTaskChallenge("001-typescript-slug-normalization")!.manifest.image;
const runner = vi.mocked(runCapturedProcess);
const result = { exitCode: 0, signal: null, durationMs: 1, timedOut: false, outputLimitExceeded: false };

describe.runIf(process.platform === "linux")("rootless Docker preflight", () => {
  beforeEach(() => {
    vi.stubEnv("TASK_RUNNER_ENABLED", "true");
    vi.spyOn(process, "getuid").mockReturnValue(1001);
    vi.spyOn(process, "getgid").mockReturnValue(1001);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    runner.mockReset();
  });

  it.each(['["name=seccomp"]', '["name=not-rootless"]', '"name=rootless"', "null", "warning: rootless"])(
    "requires an explicit rootless security option (case %#)", async (output) => {
      runner.mockResolvedValue({ ...result, output });
      await expect(assertWorkerPreflight(image)).rejects.toThrow();
      expect(runner).toHaveBeenCalledOnce();
    }
  );

  it("verifies the pinned image after confirming rootless mode", async () => {
    runner.mockResolvedValueOnce({ ...result, output: '["name=rootless","name=cgroupns"]\n' })
      .mockResolvedValueOnce({ ...result, output: "image-id" });
    await assertWorkerPreflight(image);
    expect(runner).toHaveBeenNthCalledWith(1, "docker", expect.arrayContaining(["info"]),
      expect.objectContaining({ stdoutOnly: true }));
    expect(runner).toHaveBeenNthCalledWith(2, "docker", ["image", "inspect", image, "--format", "{{.Id}}"],
      expect.any(Object));
  });
});
