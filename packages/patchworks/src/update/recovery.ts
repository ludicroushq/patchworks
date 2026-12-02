import { rmdir, unlink } from "node:fs/promises";
import { isErrnoException, pathState } from "../core/filesystem.js";
import type { GitRunner } from "../core/git.js";
import {
  assertSafeAncestors,
  resolveSafePath,
  type PatchRecovery,
  type PreparedPatchPath,
} from "./patch.js";

export async function attemptCleanup(
  failures: string[],
  step: string,
  cleanup: () => Promise<unknown>,
): Promise<void> {
  try {
    await cleanup();
  } catch (error) {
    failures.push(`${step}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function removeGeneratedPath(
  workspace: string,
  relativePath: string,
  kind: "file" | "directory" | "either" = "file",
): Promise<void> {
  const target = resolveSafePath(workspace, relativePath);
  await assertSafeAncestors(workspace, target);
  const state = await pathState(target);
  if (!state) {
    return;
  }
  try {
    if (state.isDirectory()) {
      if (kind !== "file") await rmdir(target);
    } else if (kind !== "directory") {
      await unlink(target);
    }
  } catch (error) {
    const code = isErrnoException(error) ? error.code : undefined;
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") {
      throw error;
    }
  }
}

export async function rollbackPatch(
  workspace: string,
  preparedPaths: readonly PreparedPatchPath[],
  recovery: PatchRecovery,
  gitRunner: GitRunner,
  failures: string[],
): Promise<void> {
  if (!recovery.mode) {
    return;
  }

  const addedPaths = [...recovery.artifactFiles];
  // Remove added files first so restored descendants can reclaim their directories.
  for (const prepared of preparedPaths) {
    if (prepared.wasTracked) continue;
    const relativePath = prepared.path;
    addedPaths.push(relativePath);
    await attemptCleanup(failures, `Remove ${relativePath}`, () =>
      removeGeneratedPath(workspace, relativePath, prepared.isGitlink ? "either" : "file"),
    );
  }
  if (addedPaths.length) {
    await attemptCleanup(failures, "Remove generated index entries", () =>
      gitRunner(["update-index", "--force-remove", "-z", "--stdin"], {
        input: `${addedPaths.join("\0")}\0`,
      }),
    );
  }

  const trackedPaths: string[] = [];
  for (const prepared of preparedPaths) {
    const relativePath = prepared.path;
    if (prepared.wasTracked) {
      await attemptCleanup(failures, `Restore ${relativePath}`, async () => {
        const target = resolveSafePath(workspace, relativePath);
        await assertSafeAncestors(workspace, target);
        if (!prepared.isGitlink && (await pathState(target))?.isDirectory()) {
          throw new Error("a directory now occupies the patched path");
        }
        trackedPaths.push(relativePath);
      });
    }
    if (recovery.mode === "reject") {
      const reject = `${relativePath}.rej`;
      await attemptCleanup(failures, `Remove ${reject}`, () =>
        removeGeneratedPath(workspace, reject),
      );
    }
  }

  for (let index = 0; index < trackedPaths.length; index += 200) {
    await attemptCleanup(failures, "Restore tracked patch paths", () =>
      gitRunner([
        "--literal-pathspecs",
        "restore",
        "--source=HEAD",
        "--staged",
        "--worktree",
        "--no-recurse-submodules",
        "--",
        ...trackedPaths.slice(index, index + 200),
      ]),
    );
  }
  for (const file of recovery.artifactFiles) {
    await attemptCleanup(failures, `Remove ${file}`, () => removeGeneratedPath(workspace, file));
  }
  const directories = [...recovery.artifactDirectories].sort(
    (left, right) => right.length - left.length,
  );
  for (const directory of directories) {
    await attemptCleanup(failures, `Remove ${directory}`, () =>
      removeGeneratedPath(workspace, directory, "directory"),
    );
  }
}
