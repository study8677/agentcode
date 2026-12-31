import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { getTaskChallenge, listReadyTaskChallenges, taskChallengeManifestSchema } from "../../src/lib/task-runner/challenge";

describe("Task challenge loader", () => {
  it("loads the READY Alpha challenge with a content-derived version", () => {
    const challenge = getTaskChallenge("001-typescript-slug-normalization");

    expect(challenge?.manifest.status).toBe("READY");
    expect(challenge?.manifest.editablePaths).toEqual(["src/slug.ts"]);
    expect(challenge?.manifest.image).toMatch(/@sha256:[a-f0-9]{64}$/);
    expect(challenge?.version).toMatch(/^[a-f0-9]{64}$/);
  });

  it("does not resolve unsafe or unknown slugs", () => {
    expect(getTaskChallenge("../../etc")).toBeNull();
    expect(getTaskChallenge("missing-task")).toBeNull();
  });

  it.each(["C:/starter", "C:starter", "starter\\seed", "starter/../hidden", "starter\0"])(
    "requires portable seed and editable paths (case %#)", (value) => {
      const { manifest } = getTaskChallenge("001-typescript-slug-normalization")!;
      expect(taskChallengeManifestSchema.safeParse({ ...manifest, editablePaths: [value] }).success).toBe(false);
      expect(taskChallengeManifestSchema.safeParse({ ...manifest, starterDirectory: value }).success).toBe(false);
    }
  );
});

it("discovers all READY challenges, skips drafts and rejects symlinked manifests", async () => {
  const { manifest } = getTaskChallenge("001-typescript-slug-normalization")!;
  const temp = await mkdtemp(path.join(tmpdir(), "task-challenges-"));
  const root = path.join(temp, "challenges/task");
  try {
    for (const slug of ["alpha", "beta", "draft"]) {
      const directory = path.join(root, slug);
      await mkdir(path.join(directory, manifest.starterDirectory), { recursive: true });
      await mkdir(path.join(directory, manifest.hiddenDirectory), { recursive: true });
      await writeFile(path.join(directory, "manifest.json"), JSON.stringify({
        ...manifest, slug, status: slug === "draft" ? "DRAFT" : "READY"
      }));
    }
    vi.spyOn(process, "cwd").mockReturnValue(temp);
    expect(listReadyTaskChallenges().map((c) => c.manifest.slug)).toEqual(["alpha", "beta"]);
    await mkdir(path.join(root, "invalid"));
    const invalid = path.join(root, "invalid/manifest.json");
    if (process.platform === "win32") await symlink(path.join(root, "alpha"), invalid, "junction");
    else await symlink("../alpha/manifest.json", invalid);
    expect(listReadyTaskChallenges).toThrow(/regular file/);
  } finally {
    vi.restoreAllMocks();
    await rm(temp, { recursive: true, force: true });
  }
});

it("refuses to copy hidden checks into a public workspace", async () => {
  const { manifest } = getTaskChallenge("001-typescript-slug-normalization")!;
  const temp = await mkdtemp(path.join(tmpdir(), "task-seeds-"));
  try {
    const directory = path.join(temp, "challenges/task/alpha");
    await mkdir(path.join(directory, "starter/tests"), { recursive: true });
    vi.spyOn(process, "cwd").mockReturnValue(temp);
    for (const hiddenDirectory of ["starter", "starter/tests"]) {
      await writeFile(path.join(directory, "manifest.json"), JSON.stringify({ ...manifest, slug: "alpha", hiddenDirectory }));
      expect(() => getTaskChallenge("alpha")).toThrow(/disjoint/);
    }
  } finally {
    vi.restoreAllMocks();
    await rm(temp, { recursive: true, force: true });
  }
});
