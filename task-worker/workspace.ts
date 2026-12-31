import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { TaskChallenge } from "../src/lib/task-runner/challenge";

const WORKSPACE_PREFIX = "agentcode-task-";
const MAX_SEED_BYTES = 64 * 1024 * 1024;

async function copyTrustedTree(source: string, destination: string, state: { bytes: number }): Promise<void> {
  const sourceStat = await lstat(source);

  if (sourceStat.isSymbolicLink()) {
    throw new Error(`Challenge seed contains a symlink: ${source}`);
  }

  if (sourceStat.isDirectory()) {
    await mkdir(destination, { recursive: true, mode: 0o700 });

    for (const entry of await readdir(source)) {
      await copyTrustedTree(path.join(source, entry), path.join(destination, entry), state);
    }
    return;
  }

  if (!sourceStat.isFile()) {
    throw new Error(`Challenge seed contains a non-regular file: ${source}`);
  }

  state.bytes += sourceStat.size;

  if (state.bytes > MAX_SEED_BYTES) {
    throw new Error("Challenge seed exceeds the 64 MiB worker limit.");
  }

  await copyFile(source, destination);
}

export type TaskWorkspace = {
  root: string;
  hidden: string;
  parent: string;
};

export async function createTaskWorkspace(challenge: TaskChallenge): Promise<TaskWorkspace> {
  const parent = await mkdtemp(path.resolve(tmpdir(), WORKSPACE_PREFIX));
  const workspace = path.join(parent, "workspace");
  const hidden = path.join(parent, "hidden");
  const state = { bytes: 0 };

  try {
    await mkdir(workspace, { recursive: true, mode: 0o700 });

    for (const entry of await readdir(challenge.starterDirectory)) {
      await copyTrustedTree(
        path.join(challenge.starterDirectory, entry),
        path.join(workspace, entry),
        state
      );
    }

    await mkdir(path.join(workspace, ".cache"), { mode: 0o700 });
    // Docker cannot create nested mount points inside the read-only bind.
    await mkdir(path.join(workspace, ".agentcode-hidden"), { mode: 0o700 });
    await copyTrustedTree(challenge.hiddenDirectory, hidden, state);
    return { root: workspace, hidden, parent };
  } catch (error) {
    await rm(parent, { recursive: true, force: true });
    throw error;
  }
}

// Rootless Docker maps the non-root container UID to a subordinate host UID.
// Keep the mkdtemp parent private and grant read/traverse only inside the binds.
export async function prepareTaskMounts(workspace: TaskWorkspace): Promise<void> {
  async function prepare(entry: string): Promise<void> {
    const stat = await lstat(entry);
    if (stat.isDirectory()) {
      await chmod(entry, 0o755);
      for (const child of await readdir(entry)) await prepare(path.join(entry, child));
    } else if (stat.isFile() && stat.nlink === 1) {
      await chmod(entry, 0o644);
    } else {
      throw new Error("Unexpected task mount entry.");
    }
  }
  await prepare(workspace.root);
  await prepare(workspace.hidden);
}

export async function removeTaskWorkspace(workspace: TaskWorkspace): Promise<void> {
  const name = path.basename(workspace.parent);
  if (workspace.parent !== path.resolve(tmpdir(), name) || !name.startsWith(WORKSPACE_PREFIX)
    || !/^[A-Za-z0-9]{6}$/.test(name.slice(WORKSPACE_PREFIX.length))) {
    throw new Error("Refusing to remove a directory outside the task workspace prefix.");
  }

  await rm(workspace.parent, { recursive: true, force: true });
}
