import { lstat } from "node:fs/promises";
import { isErrnoException } from "../core/filesystem.js";
import { DIFF_ARGS } from "../core/git.js";
import type { GitRunner } from "../core/git.js";
import { assertSafeAncestors, resolveSafePath } from "./patch.js";
import type { PatchRecovery, PreparedPatchPath } from "./patch.js";

// The repository lock serializes Patchworks runs, not editors or other Git
// commands. Do not remove a later edit just because its path is in our patch.
async function fileIdentity(target: string): Promise<string> {
  try {
    const state = await lstat(target, { bigint: true });
    const id = [state.dev, state.ino, state.mode];
    if (!state.isDirectory()) id.push(state.size, state.mtimeNs, state.ctimeNs);
    return id.join(":");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") return "missing";
    throw error;
  }
}

async function indexEntries(paths: Set<string>, gitRunner: GitRunner) {
  const entries = new Map<string, string>();
  // ls-files --stage gives an intent-to-add entry the same object ID as an
  // intentionally staged empty file. Only the latter is a staged change.
  const { stdout } = await gitRunner(
    [
      ...DIFF_ARGS,
      "--cached",
      "--ita-invisible-in-index",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "-z",
    ],
    { output: "paths" },
  );
  const records = stdout.split("\0");
  for (let i = 0; i < records.length - 1; i += 2) {
    const file = records[i + 1];
    const record = records[i];
    if (!record || !file) throw new Error("Incomplete staged Git diff");
    // A literal Git pathspec can match a subtree, including a staged file
    // below a deleted gitlink. Protect the parent in that case too.
    for (let end = file.length; end > 0; end = file.lastIndexOf("/", end - 1)) {
      const ancestor = file.slice(0, end);
      if (paths.has(ancestor)) {
        entries.set(ancestor, (entries.get(ancestor) ?? "") + record + "\0" + file + "\0");
      }
    }
  }
  return entries;
}

export async function capturePatchState(
  workspace: string,
  prepared: readonly PreparedPatchPath[],
  recovery: PatchRecovery,
  gitRunner: GitRunner,
) {
  const paths = new Set([...prepared.map((item) => item.path), ...recovery.artifactFiles]);
  const index = await indexEntries(paths, gitRunner);
  const files = new Map<string, string>();
  const replacements = prepared.filter((item) => item.replacesDirectory);
  for (const file of paths) {
    // A replacement now occupies its former children's parent. Never follow
    // that file (which may be a symlink) while collecting rollback state.
    if (replacements.some((parent) => file.startsWith(parent.path + "/"))) continue;
    const target = resolveSafePath(workspace, file);
    await assertSafeAncestors(workspace, target);
    files.set(file, await fileIdentity(target));
  }
  return async (failures: string[]) => {
    const current = await indexEntries(paths, gitRunner);
    const changedIndex = new Set<string>();
    for (const file of paths) {
      if (current.get(file) !== index.get(file)) {
        changedIndex.add(file);
        failures.push(`Preserved a later index change at ${file}`);
      }
    }
    const preserved = new Set(changedIndex);
    for (const [file, identity] of files) {
      const target = resolveSafePath(workspace, file);
      try {
        await assertSafeAncestors(workspace, target);
        if (identity !== (await fileIdentity(target))) {
          preserved.add(file);
          failures.push(`Preserved a later working tree change at ${file}`);
        }
      } catch (error) {
        failures.push(`Check ${file}: ${error instanceof Error ? error.message : String(error)}`);
        preserved.add(file);
      }
    }
    // Restoring a descendant can also remove a later edit to its parent.
    for (const parent of replacements) {
      if (!preserved.has(parent.path)) continue;
      for (const file of paths) {
        if (file.startsWith(parent.path + "/")) preserved.add(file);
      }
    }
    return { preserved, changedIndex };
  };
}
