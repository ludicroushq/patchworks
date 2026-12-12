import { constants } from "node:fs";
import { copyFile, lstat, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { isErrnoException, pathState } from "../core/filesystem.js";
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

async function indexEntries(gitRunner: GitRunner, indexFile?: string) {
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
    { output: "paths", ...(indexFile ? { indexFile } : {}) },
  );
  const records = stdout.split("\0");
  for (let i = 0; i < records.length - 1; i += 2) {
    const file = records[i + 1];
    const record = records[i];
    if (!record || !file) throw new Error("Incomplete staged Git diff");
    entries.set(file, record);
  }
  return entries;
}

function createPatchOwnership(
  workspace: string,
  prepared: readonly PreparedPatchPath[],
  gitRunner: GitRunner,
) {
  const paths = new Set(prepared.map((item) => item.path));
  const replacements = prepared.filter((item) => item.replacesDirectory);
  const files = new Map<string, string>();
  const index = new Map<string, string>();
  const before = new Map<string, string>();

  async function recordFile(file: string) {
    const target = resolveSafePath(workspace, file);
    await assertSafeAncestors(workspace, target);
    files.set(file, await fileIdentity(target));
    paths.add(file);
  }

  function forgetFile(file: string) {
    paths.delete(file);
    files.delete(file);
  }

  async function recordIndex(filesToRecord: Iterable<string>) {
    const staged = await indexEntries(gitRunner);
    for (const file of filesToRecord) {
      const entry = staged.get(file);
      if (entry) index.set(file, entry);
      else index.delete(file);
    }
  }

  // Once reset succeeds, even a later stage of the identical blob belongs to
  // the user. Forget each batch immediately so a later batch can fail safely.
  function recordReset(batch: readonly string[]) {
    for (const file of batch) index.delete(file);
  }

  async function recordApply(mode: "index" | "reject" | "partial") {
    // Record files immediately after Git writes them, before any fallible
    // unstaging, ignore checks, or artifact creation.
    for (const file of paths) {
      // A failed apply can leave the old directory, or replace it before
      // failing on a later path. Only inspect children while it is a directory.
      const parent = replacements.find((item) => file.startsWith(item.path + "/"));
      if (parent) {
        const target = resolveSafePath(workspace, parent.path);
        if (mode !== "partial" || !(await pathState(target))?.isDirectory()) continue;
      }
      await recordFile(file);
    }
    // Worktree-only reject application does not write to the clean index.
    if (mode === "index" && paths.size) await recordIndex(paths);
  }

  // Git can truncate a file before its required smudge filter fails. Restoring
  // from HEAD would invoke that same filter, so retain its exact checkout bytes.
  async function snapshotBeforeApply(directory: string) {
    const originals = new Map<string, string>();
    if (!prepared.length) return originals;
    const { stdout } = await gitRunner(["check-attr", "-z", "--stdin", "filter"], {
      input: prepared.map((item) => item.path).join("\0") + "\0",
      output: "paths",
    });
    const fields = stdout.split("\0");
    for (let offset = 0; offset < prepared.length; offset += 1) {
      const item = prepared[offset];
      const filter = fields[3 * offset + 2];
      if (!item || fields[3 * offset] !== item.path || fields[3 * offset + 1] !== "filter") {
        throw new Error("Unable to read Git filter attributes");
      }
      const target = resolveSafePath(workspace, item.path);
      await assertSafeAncestors(workspace, target);
      before.set(item.path, await fileIdentity(target));
      if (!item.wasTracked || filter === "unspecified" || filter === "unset") continue;
      if (!(await pathState(target))?.isFile()) continue;
      const backup = path.join(directory, `original-${offset}`);
      await copyFile(target, backup, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      originals.set(item.path, backup);
    }
    return originals;
  }

  // Git can remove old paths before a write fails. Start with no permission to
  // roll back any file, even if reconstructing the expected index also fails.
  let partialWrites: Set<string> | undefined;
  const unexpected = new Set<string>();
  async function recordPartialApply(
    directory: string,
    args: readonly string[],
    diagnostic: string,
  ) {
    partialWrites = new Set();
    await recordApply("partial");
    for (const [file, identity] of files) {
      if (identity === before.get(file)) continue;
      if (identity === "missing") {
        partialWrites.add(file);
        continue;
      }
      const target = resolveSafePath(workspace, file);
      const state = await pathState(target);
      if (state?.isFile() && !state.size && diagnostic.includes(`fatal: ${file}: smudge filter `)) {
        partialWrites.add(file);
        continue;
      }
      unexpected.add(file);
    }
    if (!unexpected.size) return;

    // A working-tree diff runs clean filters, which may themselves be broken.
    // Only unmodified patch output is safe to remove. Keep other local bytes.
    const indexFile = path.join(directory, "expected-index");
    await gitRunner(["read-tree", "HEAD"], { indexFile });
    await gitRunner(["apply", "--cached", ...args], { indexFile });
    const expected = await indexEntries(gitRunner, indexFile);
    for (const file of unexpected) {
      const entry = expected.get(file)?.split(" ");
      if (!entry?.[3]) continue;
      const target = resolveSafePath(workspace, file);
      await assertSafeAncestors(workspace, target);
      const state = await pathState(target);
      if (state?.isFile() && (entry[1] === "100644" || entry[1] === "100755")) {
        if (Boolean(Number(state.mode) & 0o100) !== (entry[1] === "100755")) continue;
        // Compare the bytes Git would check out. Cleaning the actual file could
        // hide an editor's line-ending change, and the blob may itself be LF.
        const checkout = await gitRunner(["cat-file", "--filters", `--path=${file}`, entry[3]], {
          indexFile,
          output: "buffer",
          allowFailure: true,
        });
        if (checkout.code !== 0 || checkout.stdoutBytes?.length !== state.size) continue;
        if (!checkout.stdoutBytes.equals(await readFile(target))) continue;
      } else if (state?.isSymbolicLink() && entry[1] === "120000") {
        const hash = await gitRunner(["hash-object", "--stdin"], {
          input: await readlink(target, { encoding: "buffer" }),
        });
        if (hash.stdout.trim() !== entry[3]) continue;
      } else {
        continue;
      }
      partialWrites.add(file);
      unexpected.delete(file);
    }
  }

  async function inspect(failures: string[]) {
    const current = await indexEntries(gitRunner);
    const changedIndex = new Set<string>();
    // Unstaging leaves no delta from HEAD. Protect only new or different
    // stages, including children a literal parent pathspec could restore.
    for (const [file, record] of current) {
      if (index.get(file) === record) continue;
      for (let end = file.length; end > 0; end = file.lastIndexOf("/", end - 1)) {
        const ancestor = file.slice(0, end);
        if (!paths.has(ancestor)) continue;
        changedIndex.add(ancestor);
        failures.push(`Preserved a later index change at ${file}`);
      }
    }
    const preserved = new Set(changedIndex);
    for (const file of unexpected) {
      preserved.add(file);
      failures.push(`Preserved an unexpected working tree change at ${file}`);
    }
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
    if (partialWrites) {
      for (const file of paths) {
        if (partialWrites.has(file)) continue;
        // A verified replacement removed the former children in the same
        // operation. Restoring them is safe after removing the replacement.
        const parent = replacements.find((item) => file.startsWith(item.path + "/"));
        if (!parent || !partialWrites.has(parent.path)) preserved.add(file);
      }
    }
    const indexOnly = new Set(
      [...preserved].filter((file) => current.has(file) && !changedIndex.has(file)),
    );
    return { preserved, changedIndex, indexOnly };
  }

  return {
    snapshotBeforeApply,
    recordPartialApply,
    recordApply,
    recordFile,
    forgetFile,
    recordIndex,
    recordReset,
    inspect,
  };
}

export type PatchOwnership = ReturnType<typeof createPatchOwnership>;

export function createPatchRecovery(
  workspace: string,
  prepared: readonly PreparedPatchPath[],
  gitRunner: GitRunner,
): PatchRecovery {
  return {
    artifactFiles: [],
    artifactDirectories: [],
    pendingRejects: new Set(),
    ownership: createPatchOwnership(workspace, prepared, gitRunner),
  };
}
