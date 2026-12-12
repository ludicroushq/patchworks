import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { pathState } from "../core/filesystem.js";
import type { GitRunner } from "../core/git.js";
import type { PatchOwnership } from "./ownership.js";

export type PreparedPatchPath = {
  isGitlink: boolean;
  path: string;
  replacesDirectory?: true;
  replacesGitlink?: true;
  wasTracked: boolean;
};

export type PatchRecovery = {
  mode?: "index" | "reject" | "partial";
  filteredOriginals?: Map<string, string>;
  artifactFiles: string[];
  artifactDirectories: string[];
  pendingRejects: Set<string>;
  ownership: PatchOwnership;
};

export type PatchApplicationResult = {
  alreadyApplied: boolean;
  hadConflicts: boolean;
  conflictArtifact?: string;
  rejectArtifacts: string[];
  diagnostic?: string;
};

export function resolveSafePath(workspace: string, relativePath: string): string {
  if (!relativePath || path.isAbsolute(relativePath)) {
    throw new Error(`Template patch contains an unsafe path: ${relativePath}`);
  }
  const resolved = path.resolve(workspace, relativePath);
  const relative = path.relative(workspace, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`)) {
    throw new Error(`Template patch escapes the repository: ${relativePath}`);
  }
  return resolved;
}

export async function assertSafeAncestors(
  workspace: string,
  filePath: string,
  missing?: Set<string>,
): Promise<void> {
  const relative = path.relative(workspace, path.dirname(filePath));
  if (!relative || relative === ".") {
    return;
  }

  let current = workspace;
  for (const component of relative.split(path.sep)) {
    current = path.join(current, component);
    const state = await pathState(current);
    if (!state) {
      if (missing) {
        let directory = path.dirname(filePath);
        while (directory !== path.dirname(current)) {
          missing.add(path.relative(workspace, directory));
          directory = path.dirname(directory);
        }
      }
      return;
    }
    if (state.isSymbolicLink() || !state.isDirectory()) {
      throw new Error(
        `Refusing to apply a template patch through unsafe path ${path.relative(workspace, current)}`,
      );
    }
  }
}

async function assertConflictDestination(workspace: string, commit: string): Promise<void> {
  const base = path.join(workspace, ".patchworks-rejects");
  const baseState = await pathState(base);
  if (baseState && (baseState.isSymbolicLink() || !baseState.isDirectory())) {
    throw new Error(
      ".patchworks-rejects must be a real directory (symbolic links are not allowed)",
    );
  }
  if (await pathState(path.join(base, commit))) {
    throw new Error(`Refusing to overwrite existing conflict artifacts for ${commit}`);
  }
}

async function directoryContainsOnlyPatchedFiles(
  workspace: string,
  relativePath: string,
  trackedPaths: ReadonlySet<string>,
  patchPaths: ReadonlySet<string>,
): Promise<boolean> {
  const entries = await readdir(path.join(workspace, relativePath), {
    withFileTypes: true,
  });
  if (!entries.length) return false;

  for (const entry of entries) {
    const child = `${relativePath}/${entry.name}`;
    const covered = entry.isDirectory()
      ? await directoryContainsOnlyPatchedFiles(workspace, child, trackedPaths, patchPaths)
      : trackedPaths.has(child) && patchPaths.has(child);
    if (!covered) return false;
  }
  return true;
}

export async function trackedPatchPaths(gitRunner: GitRunner, relativePath: string) {
  const tracked = await gitRunner(
    ["--literal-pathspecs", "ls-files", "-v", "-z", "--", relativePath],
    { output: "paths" },
  );
  const paths = new Set<string>();
  for (const record of tracked.stdout.split("\0")) {
    if (!record) continue;
    // -v marks skip-worktree entries S and assume-unchanged entries lowercase.
    // Neither status nor later rollback can reliably account for hidden edits.
    const name = record.slice(2);
    if (!record.startsWith("H ")) {
      throw new Error(
        `Cannot update ${name} safely. Clear skip-worktree or assume-unchanged and review local changes before retrying.`,
      );
    }
    paths.add(name);
  }
  return paths;
}

export async function preparePatchPaths(
  workspace: string,
  patchPaths: readonly string[],
  nextCommit: string,
  gitRunner: GitRunner,
  {
    gitlinkPaths = new Set(),
    removedPaths = new Set(),
    replacedGitlinks = new Set(),
    missingDirectories,
  }: {
    gitlinkPaths?: ReadonlySet<string>;
    removedPaths?: ReadonlySet<string>;
    replacedGitlinks?: ReadonlySet<string>;
    missingDirectories?: Set<string>;
  } = {},
): Promise<PreparedPatchPath[]> {
  await assertConflictDestination(workspace, nextCommit);
  const prepared: PreparedPatchPath[] = [];

  const paths = new Set(patchPaths);
  for (const relativePath of paths) {
    const target = resolveSafePath(workspace, relativePath);
    if (relativePath === ".patchworks-rejects" || relativePath.startsWith(".patchworks-rejects/")) {
      throw new Error(
        `Template path ${relativePath} is reserved for Patchworks conflict artifacts.`,
      );
    }
    for (
      let slash = relativePath.indexOf("/");
      slash >= 0;
      slash = relativePath.indexOf("/", slash + 1)
    ) {
      const parent = relativePath.slice(0, slash);
      if (removedPaths.has(parent) && !gitlinkPaths.has(parent)) {
        throw new Error(
          `Cannot prepare the file-to-directory replacement at ${parent} without staging the removed file. Split the template change into separate deletion and addition commits.`,
        );
      }
    }
    await assertSafeAncestors(workspace, target, missingDirectories);
    const targetState = await pathState(target);
    const trackedPaths = await trackedPatchPaths(gitRunner, relativePath);
    const wasTracked = trackedPaths.has(relativePath);
    if (
      wasTracked &&
      gitlinkPaths.has(relativePath) &&
      targetState?.isDirectory() &&
      (replacedGitlinks.has(relativePath) ||
        patchPaths.some((child) => child.startsWith(relativePath + "/"))) &&
      (await readdir(target)).length > 0
    ) {
      throw new Error(
        `Refusing to replace populated gitlink ${relativePath}. Preserve its checkout elsewhere before retrying.`,
      );
    }
    const replacesDirectory =
      !wasTracked &&
      targetState?.isDirectory() &&
      (await directoryContainsOnlyPatchedFiles(workspace, relativePath, trackedPaths, paths));
    if (!wasTracked && targetState && !replacesDirectory) {
      throw new Error(
        `Template path ${relativePath} already exists as an ignored or untracked file. Patchworks will not overwrite it.`,
      );
    }

    if (replacesDirectory && gitlinkPaths.has(relativePath)) {
      throw new Error(
        `Cannot replace tracked directory ${relativePath} with a gitlink while keeping its removed files unstaged.`,
      );
    }
    const rejectPath = `${target}.rej`;
    if (await pathState(rejectPath)) {
      throw new Error(
        `Reject path ${relativePath}.rej already exists. Remove or preserve it elsewhere before updating.`,
      );
    }
    prepared.push({
      isGitlink: gitlinkPaths.has(relativePath),
      path: relativePath,
      ...(replacedGitlinks.has(relativePath) ? { replacesGitlink: true as const } : {}),
      ...(replacesDirectory ? { replacesDirectory: true as const } : {}),
      wasTracked,
    });
  }

  return prepared;
}

async function markNewFilesForReview(
  workspace: string,
  paths: readonly string[],
  gitRunner: GitRunner,
): Promise<void> {
  const existing: string[] = [];
  for (const relativePath of paths) {
    const target = resolveSafePath(workspace, relativePath);
    await assertSafeAncestors(workspace, target);
    const state = await pathState(target);
    if (state && !state.isDirectory()) {
      existing.push(relativePath);
    }
  }

  for (let index = 0; index < existing.length; index += 200) {
    await gitRunner([
      "--literal-pathspecs",
      "add",
      "--intent-to-add",
      "--force",
      "--",
      ...existing.slice(index, index + 200),
    ]);
  }
}

async function unstageForReview(
  workspace: string,
  preparedPaths: readonly PreparedPatchPath[],
  gitRunner: GitRunner,
  recovery: PatchRecovery,
): Promise<void> {
  const ordinaryPaths = preparedPaths.filter(({ isGitlink }) => !isGitlink);
  for (let index = 0; index < ordinaryPaths.length; index += 200) {
    const batch = ordinaryPaths.slice(index, index + 200).map((item) => item.path);
    await gitRunner(["--literal-pathspecs", "reset", "--quiet", "HEAD", "--", ...batch]);
    recovery.ownership.recordReset(batch);
  }
  // Keep the pointer deletion staged, but leave the ordinary file replacing it
  // visible to plain git diff, just like any other addition.
  const replacements = preparedPaths
    .filter((item) => item.replacesGitlink)
    .map((item) => item.path);
  if (replacements.length) {
    await gitRunner(["update-index", "--force-remove", "-z", "--stdin"], {
      input: replacements.join("\0") + "\0",
    });
    await recovery.ownership.recordIndex(replacements);
  }
  // Adding a directory replacement with intent-to-add would stage the removed children.
  const additions = ordinaryPaths
    .filter(({ wasTracked, replacesDirectory }) => !wasTracked && !replacesDirectory)
    .map((item) => item.path);
  await markNewFilesForReview(workspace, [...additions, ...replacements], gitRunner);
}

async function createConflictArtifacts(
  workspace: string,
  patchFile: string,
  commit: string,
  recovery: PatchRecovery,
): Promise<{ fullPatch: string; rejectArtifacts: string[] }> {
  const base = path.join(workspace, ".patchworks-rejects");
  const directory = path.join(base, commit);
  if (await mkdir(base, { recursive: true, mode: 0o755 })) {
    recovery.artifactDirectories.push(path.relative(workspace, base));
  }
  const baseState = await lstat(base);
  if (baseState.isSymbolicLink() || !baseState.isDirectory()) {
    throw new Error(
      ".patchworks-rejects must be a real directory (symbolic links are not allowed)",
    );
  }
  await mkdir(directory, { mode: 0o755 });
  recovery.artifactDirectories.push(path.relative(workspace, directory));

  const fullPatchPath = path.join(directory, "template.patch");
  await copyFile(patchFile, fullPatchPath, constants.COPYFILE_EXCL);
  const fullPatch = path.relative(workspace, fullPatchPath);
  recovery.artifactFiles.push(fullPatch);
  await recovery.ownership.recordFile(fullPatch);
  const rejectArtifacts: string[] = [];

  for (const relativePath of recovery.pendingRejects) {
    const source = resolveSafePath(workspace, relativePath);
    await assertSafeAncestors(workspace, source);
    const destination = resolveSafePath(
      workspace,
      path.join(".patchworks-rejects", commit, "files", relativePath),
    );
    await assertSafeAncestors(workspace, destination);
    const parent = path.dirname(destination);
    const firstCreated = await mkdir(parent, { recursive: true, mode: 0o755 });
    if (firstCreated) {
      let created = parent;
      while (created !== firstCreated) {
        recovery.artifactDirectories.push(path.relative(workspace, created));
        created = path.dirname(created);
      }
      recovery.artifactDirectories.push(path.relative(workspace, firstCreated));
    }
    await copyFile(source, destination, constants.COPYFILE_EXCL);
    const reject = path.relative(workspace, destination);
    rejectArtifacts.push(reject);
    recovery.artifactFiles.push(reject);
    await recovery.ownership.recordFile(reject);
    await unlink(source);
    recovery.pendingRejects.delete(relativePath);
    recovery.ownership.forgetFile(relativePath);
  }

  return {
    fullPatch,
    rejectArtifacts,
  };
}

export async function applyPatch(
  workspace: string,
  patchFile: string,
  nextCommit: string,
  preparedPaths: readonly PreparedPatchPath[],
  gitRunner: GitRunner,
  recovery: PatchRecovery,
): Promise<PatchApplicationResult> {
  const replacement = preparedPaths.find(({ replacesDirectory }) => replacesDirectory);
  const commonArguments = ["--binary", "--no-ignore-whitespace", "--whitespace=nowarn", patchFile];
  const check = await gitRunner(["apply", "--check", "--index", ...commonArguments], {
    allowFailure: true,
  });

  if (check.code === 0) {
    const directory = path.dirname(patchFile);
    const originals = await recovery.ownership.snapshotBeforeApply(directory);
    const result = await gitRunner(["apply", "--index", ...commonArguments], {
      allowFailure: true,
    });
    if (result.code !== 0) {
      const message = `Git could not apply the template patch. ${result.stderr.trim()}`;
      // A fatal write or index error can occur after Git removed old files.
      // Keep the original diagnostic if inspecting those writes also fails.
      if (result.code === 128) {
        recovery.filteredOriginals = originals;
        recovery.mode = "partial";
        try {
          await recovery.ownership.recordPartialApply(directory, commonArguments, result.stderr);
        } catch (cause) {
          throw new Error(`${message}\nCould not verify all partial writes: ${String(cause)}`, {
            cause,
          });
        }
      }
      throw new Error(message);
    }
    recovery.mode = "index";
    await recovery.ownership.recordApply("index");
    await unstageForReview(workspace, preparedPaths, gitRunner, recovery);
    for (const prepared of preparedPaths) {
      if (!prepared.replacesDirectory) continue;
      // Check the resulting ignore rules, including changes from this patch.
      const ignored = await gitRunner(
        ["check-ignore", "--quiet", "--no-index", "--", `./${prepared.path}`],
        { allowFailure: true },
      );
      if (ignored.code !== 1) {
        throw new Error(
          ignored.code === 0
            ? `Replacement file ${prepared.path} is ignored by Git. Remove the ignore rule before retrying.`
            : `Unable to check whether replacement file ${prepared.path} is ignored by Git. ${ignored.stderr.trim()}`,
        );
      }
    }
    return {
      alreadyApplied: false,
      hadConflicts: false,
      rejectArtifacts: [],
    };
  }

  if (check.code !== 1) {
    throw new Error(`Git could not check the template patch. ${check.stderr.trim()}`);
  }
  const reverseCheck = await gitRunner(
    ["apply", "--check", "--reverse", "--index", ...commonArguments],
    { allowFailure: true },
  );
  if (reverseCheck.code === 0) {
    return {
      alreadyApplied: true,
      hadConflicts: false,
      rejectArtifacts: [],
    };
  }

  if (reverseCheck.code !== 1) {
    throw new Error(
      `Git could not reverse-check the template patch. ${reverseCheck.stderr.trim()}`,
    );
  }

  // Reject mode can partially remove files before a directory replacement fails.
  if (replacement) {
    throw new Error(
      `Cannot safely apply the directory-to-file replacement at ${replacement.path}. Resolve the patch conflict before retrying.`,
    );
  }
  const gitlink = preparedPaths.find(({ isGitlink }) => isGitlink);
  if (gitlink) {
    // Worktree-only apply ignores pointer changes. Never advance past one.
    throw new Error(
      `Cannot safely apply an update containing gitlink ${gitlink.path} with rejected changes. Resolve the conflicting changes before retrying.\n${check.stderr.trim()}`,
    );
  }
  const rejects = new Set(preparedPaths.map((prepared) => `${prepared.path}.rej`));
  for (const prepared of preparedPaths) {
    let candidate = prepared.path;
    while (candidate !== ".") {
      if (rejects.has(candidate)) {
        throw new Error(
          `Template path ${prepared.path} conflicts with Git reject path ${candidate}. Resolve the patch conflict before retrying.`,
        );
      }
      candidate = path.posix.dirname(candidate);
    }
  }
  // A concurrent editor may have created a sibling since preflight. Git's
  // --reject is not atomic and would overwrite it without asking.
  for (const reject of rejects) {
    const target = resolveSafePath(workspace, reject);
    await assertSafeAncestors(workspace, target);
    if (await pathState(target)) {
      throw new Error(`Reject path ${reject} appeared during the update. Preserving it.`);
    }
  }
  recovery.mode = "reject";
  const result = await gitRunner(["apply", "--reject", ...commonArguments], { allowFailure: true });
  await recovery.ownership.recordApply("reject");
  if (result.code === 0) {
    await markNewFilesForReview(
      workspace,
      preparedPaths
        .filter(({ wasTracked }) => !wasTracked)
        .map(({ path: relativePath }) => relativePath),
      gitRunner,
    );
    return {
      alreadyApplied: false,
      hadConflicts: false,
      rejectArtifacts: [],
    };
  }

  for (const reject of rejects) {
    const source = resolveSafePath(workspace, reject);
    await assertSafeAncestors(workspace, source);
    const state = await pathState(source);
    if (!state) continue;
    if (!state.isFile()) throw new Error(`Git produced an unsafe reject path: ${reject}`);
    recovery.pendingRejects.add(reject);
    await recovery.ownership.recordFile(reject);
  }
  if (result.code !== 1) {
    throw new Error(
      `Git could not apply the template patch (exit ${result.code}). ${result.stderr.trim()}`,
    );
  }
  const artifacts = await createConflictArtifacts(workspace, patchFile, nextCommit, recovery);
  await markNewFilesForReview(
    workspace,
    [
      ...preparedPaths
        .filter(({ wasTracked }) => !wasTracked)
        .map(({ path: relativePath }) => relativePath),
      artifacts.fullPatch,
      ...artifacts.rejectArtifacts,
    ],
    gitRunner,
  );
  const diagnostic = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n");

  return {
    alreadyApplied: false,
    hadConflicts: true,
    conflictArtifact: artifacts.fullPatch,
    rejectArtifacts: [artifacts.fullPatch, ...artifacts.rejectArtifacts],
    ...(diagnostic ? { diagnostic } : {}),
  };
}
