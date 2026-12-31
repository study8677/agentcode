import { hostname } from "node:os";

import { closeDb } from "../src/lib/db";
import { listReadyTaskChallenges } from "../src/lib/task-runner/challenge";
import { createDefaultTaskRepository } from "../src/lib/task-runner/repository";
import { DockerTaskExecutor } from "./docker-executor";
import { assertWorkerPreflight } from "./preflight";
import { TaskWorker } from "./worker";

async function main(): Promise<void> {
  const challenges = listReadyTaskChallenges();
  if (!challenges.length) {
    throw new Error("No READY task challenges found.");
  }

  for (const image of new Set(challenges.map((challenge) => challenge.manifest.image))) {
    await assertWorkerPreflight(image);
  }
  const worker = new TaskWorker(
    createDefaultTaskRepository(),
    new DockerTaskExecutor(),
    { workerId: `${hostname()}-${process.pid}` }
  );
  const controller = new AbortController();
  const shutdown = () => controller.abort();

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  await worker.start(controller.signal);
}

void main().finally(closeDb).catch((error: unknown) => {
  process.stderr.write(`Task worker failed to start: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
});
