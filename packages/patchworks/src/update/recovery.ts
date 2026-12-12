import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { isErrnoException, pathState } from "../core/filesystem.js";
import type { GitRunner } from "../core/git.js";
import { replacePatchworksConfig, writePatchworksConfig } from "./config.js";
import type { PatchworksConfigFile } from "./config.js";
import { createPatchRecovery } from "./ownership.js";
import {
  applyPatch,
  assertSafeAncestors,
  preparePatchPaths,
  resolveSafePath,
  trackedPatchPaths,
} from "./patch.js";
import type { PatchApplicationResult, PatchRecovery, PreparedPatchPath } from "./patch.js";
import type { UpdatePatch } from "./plan.js";

const LOCK_MAX_AGE_MS = 24 * 60 * 60 * 1_000;

function lockBusy(lockPath: string, cause?: unknown): Error {
  return new Error(
    `Another Patchworks update appears to be running (${lockPath}). If it is not, remove this lock file and retry.`,
    { cause },
  );
}

async function reclaimStaleLock(lockPath: string): Promise<void> {
  // Register first so two stale readers cannot both pass the check. Each
  // removes only its own directory. Ignore abandoned claims after 24 hours.
  const prefix = path.basename(lockPath) + ".recover-";
  const directory = path.dirname(lockPath);
  const claim = await mkdtemp(path.join(directory, prefix));
  try {
    for (const name of await readdir(directory)) {
      if (!name.startsWith(prefix) || name === path.basename(claim)) continue;
      const other = await pathState(path.join(directory, name));
      if (other && Date.now() - Number(other.mtimeMs) <= LOCK_MAX_AGE_MS) {
        throw new Error(`Another Patchworks update is recovering the lock (${name}). Retry later.`);
      }
    }
    // A contender may have finished recovery since the initial stat.
    const current = await pathState(lockPath);
    if (!current) return;
    if (!current.isFile() || Date.now() - Number(current.mtimeMs) <= LOCK_MAX_AGE_MS) {
      throw lockBusy(lockPath);
    }
    await unlink(lockPath);
  } finally {
    await rmdir(claim);
  }
}

async function openRunLock(lockPath: string) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await open(lockPath, "wx", 0o600);
    } catch (error) {
      if (!isErrnoException(error) || error.code !== "EEXIST") throw error;
      if (attempt > 0) throw lockBusy(lockPath, error);
      const current = await pathState(lockPath);
      if (!current) continue;
      if (!current.isFile() || Date.now() - Number(current.mtimeMs) <= LOCK_MAX_AGE_MS) {
        throw lockBusy(lockPath, error);
      }
      await reclaimStaleLock(lockPath);
    }
  }
}

async function acquireRunLock(
  workspace: string,
  gitRunner: GitRunner,
): Promise<() => Promise<void>> {
  const gitPath = await gitRunner(["rev-parse", "--git-path", "patchworks.lock"], {
    output: "paths",
  });
  const value = gitPath.stdout.replace(/\n$/, "");
  const lockPath = path.isAbsolute(value) ? value : path.resolve(workspace, value);
  const token = `${process.pid}:${randomUUID()}`;

  const handle = await openRunLock(lockPath);
  try {
    await handle.writeFile(
      `${JSON.stringify({ token, pid: process.pid, startedAt: new Date().toISOString() })}\n`,
    );
  } catch (error) {
    // A partial write has no usable token. Check the open file's identity
    // before removing it so a replacement lock survives.
    const file = await handle.stat();
    const current = await pathState(lockPath);
    if (current?.dev === file.dev && current.ino === file.ino) await unlink(lockPath);
    throw error;
  } finally {
    await handle.close();
  }

  return async () => {
    try {
      const contents = await readFile(lockPath, "utf8");
      const parsed: unknown = JSON.parse(contents);
      if (parsed === null) {
        throw new Error(`Expected a JSON object in the update lock at ${lockPath}, found null`);
      }
      if (typeof parsed === "object" && "token" in parsed && parsed.token === token) {
        await unlink(lockPath);
      }
    } catch (error) {
      if (!isErrnoException(error) || error.code !== "ENOENT") {
        throw error;
      }
    }
  };
}

export async function beginUpdateTransaction(workspace: string, gitRunner: GitRunner) {
  const releaseLock = await acquireRunLock(workspace, gitRunner);
  const temporaryRefs: string[] = [];
  let temporaryDirectory: string | undefined;
  let preparedPaths: PreparedPatchPath[] = [];
  let patchRecovery: PatchRecovery | undefined;
  const missingDirectories = new Set<string>();
  let configToRestore: { original: PatchworksConfigFile; written: Buffer } | undefined;
  const failures: string[] = [];

  async function release(): Promise<string[]> {
    if (temporaryDirectory) {
      const directory = temporaryDirectory;
      await attemptCleanup(failures, "Remove temporary patch directory", () =>
        rm(directory, { recursive: true, force: true }),
      );
    }
    for (const reference of temporaryRefs) {
      await attemptCleanup(failures, `Remove temporary ref ${reference}`, () =>
        gitRunner(["update-ref", "-d", reference]),
      );
    }
    await attemptCleanup(failures, "Release the update lock", releaseLock);
    return failures;
  }

  return {
    trackTemporaryRef: (reference: string): void => {
      temporaryRefs.push(reference);
    },
    async prepareAndApplyPatch(patch: UpdatePatch): Promise<PatchApplicationResult> {
      const { diff, gitlinkPaths, nextCommit, patchPaths } = patch;
      await trackedPatchPaths(gitRunner, ".patchworks.json");
      if (diff.length === 0) {
        return { alreadyApplied: false, hadConflicts: false, rejectArtifacts: [] };
      }

      temporaryDirectory = await mkdtemp(path.join(tmpdir(), "patchworks-"));
      const patchFile = path.join(temporaryDirectory, `${nextCommit}.patch`);
      await writeFile(patchFile, diff, { flag: "wx" });
      preparedPaths = await preparePatchPaths(workspace, patchPaths, nextCommit, gitRunner, {
        gitlinkPaths,
        removedPaths: patch.removedPaths,
        replacedGitlinks: patch.replacedGitlinks,
        missingDirectories,
      });
      patchRecovery = createPatchRecovery(workspace, preparedPaths, gitRunner);
      return applyPatch(workspace, patchFile, nextCommit, preparedPaths, gitRunner, patchRecovery);
    },
    async recordConfig(configFile: PatchworksConfigFile, nextCommit: string): Promise<void> {
      const written = await writePatchworksConfig(
        configFile.path,
        { ...configFile.config, commit: nextCommit },
        configFile.mode,
        configFile.contents,
      );
      configToRestore = { original: configFile, written };
    },
    release,
    async rollback(error: unknown): Promise<never> {
      try {
        if (configToRestore) {
          const {
            original: { path: configPath, contents, mode },
            written,
          } = configToRestore;
          await attemptCleanup(failures, "Restore .patchworks.json", () =>
            replacePatchworksConfig(configPath, contents, mode, written),
          );
        }
        await attemptCleanup(failures, "Restore patch paths", async () => {
          if (!patchRecovery?.mode) return;
          patchRecovery.artifactDirectories.push(...missingDirectories);
          await rollbackPatch(workspace, preparedPaths, patchRecovery, gitRunner, failures);
        });
      } finally {
        await release();
      }
      if (failures.length > 0) {
        const original = error instanceof Error ? error.message : String(error);
        throw new Error(
          `${original}\n\nPatchworks recovery or cleanup also failed:\n${failures.join("\n")}`,
          { cause: error },
        );
      }
      throw error;
    },
  };
}

async function attemptCleanup(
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

async function rollbackPatch(
  workspace: string,
  preparedPaths: readonly PreparedPatchPath[],
  recovery: PatchRecovery,
  gitRunner: GitRunner,
  failures: string[],
): Promise<void> {
  const { preserved, changedIndex, indexOnly } = await recovery.ownership.inspect(failures);
  // A later file edit is independent of the intent-to-add entry we created.
  // Keep its bytes but remove our index entry unless the user staged it.
  const addedPaths = recovery.artifactFiles.filter((file) => !changedIndex.has(file));
  // Remove added files first so restored descendants can reclaim their directories.
  for (const prepared of preparedPaths) {
    if (prepared.wasTracked || changedIndex.has(prepared.path)) continue;
    const relativePath = prepared.path;
    addedPaths.push(relativePath);
    if (preserved.has(relativePath)) continue;
    await attemptCleanup(failures, `Remove ${relativePath}`, () =>
      removeGeneratedPath(workspace, relativePath, prepared.isGitlink ? "either" : "file"),
    );
  }
  if (addedPaths.length && recovery.mode !== "partial") {
    await attemptCleanup(failures, "Remove generated index entries", () =>
      gitRunner(["update-index", "--force-remove", "-z", "--stdin"], {
        input: `${addedPaths.join("\0")}\0`,
      }),
    );
  }

  // A worktree edit can arrive before ordinary files are unstaged. Removing
  // our stage in that case must leave the editor's bytes untouched.
  const stagesToRestore = preparedPaths
    .filter((item) => item.wasTracked && indexOnly.has(item.path))
    .map((item) => item.path);
  for (let i = 0; i < stagesToRestore.length; i += 200) {
    await attemptCleanup(failures, "Restore index without replacing later edits", () =>
      gitRunner([
        "--literal-pathspecs",
        "restore",
        "--source=HEAD",
        "--staged",
        "--",
        ...stagesToRestore.slice(i, i + 200),
      ]),
    );
  }

  const trackedPaths: string[] = [];
  for (const prepared of preparedPaths) {
    const relativePath = prepared.path;
    if (prepared.wasTracked && !preserved.has(relativePath)) {
      await attemptCleanup(failures, `Restore ${relativePath}`, async () => {
        const target = resolveSafePath(workspace, relativePath);
        await assertSafeAncestors(workspace, target);
        if (!prepared.isGitlink && (await pathState(target))?.isDirectory()) {
          throw new Error("a directory now occupies the patched path");
        }
        const original = recovery.filteredOriginals?.get(relativePath);
        if (original) {
          const state = await pathState(target);
          if (state) await unlink(target);
          await copyFile(original, target, constants.COPYFILE_EXCL);
        } else {
          trackedPaths.push(relativePath);
        }
      });
    }
  }
  for (const reject of recovery.pendingRejects) {
    if (preserved.has(reject)) continue;
    await attemptCleanup(failures, `Remove ${reject}`, () =>
      removeGeneratedPath(workspace, reject),
    );
  }

  for (let index = 0; index < trackedPaths.length; index += 200) {
    await attemptCleanup(failures, "Restore tracked patch paths", () =>
      gitRunner([
        "--literal-pathspecs",
        "restore",
        "--source=HEAD",
        ...(recovery.mode === "partial" ? [] : ["--staged"]),
        "--worktree",
        "--no-recurse-submodules",
        "--",
        ...trackedPaths.slice(index, index + 200),
      ]),
    );
  }
  for (const file of recovery.artifactFiles) {
    if (preserved.has(file)) continue;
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
