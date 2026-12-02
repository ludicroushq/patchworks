import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  rename,
} from "node:fs/promises";
import path from "node:path";
import type { GitRunner } from "../core/git.js";

export type PreparedPatchPath = {
  isGitlink: boolean;
  path: string;
  replacesDirectory?: true;
  wasTracked: boolean;
};

export type PatchRecovery = {
  mode?: "index" | "reject";
  artifactFiles: string[];
  artifactDirectories: string[];
};

export type PatchApplicationResult = {
  alreadyApplied: boolean;
  hadConflicts: boolean;
  conflictArtifact?: string;
  rejectArtifacts: string[];
  stagedPaths: string[];
  diagnostic?: string;
};

export async function pathState(filePath: string) {
  try {
    return await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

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
      return;
    }
    if (state.isSymbolicLink() || !state.isDirectory()) {
      throw new Error(
        `Refusing to apply a template patch through unsafe path ${path.relative(workspace, current)}`,
      );
    }
  }
}

async function assertConflictDestination(
  workspace: string,
  commit: string,
): Promise<void> {
  const base = path.join(workspace, ".patchworks-rejects");
  const baseState = await pathState(base);
  if (baseState && (baseState.isSymbolicLink() || !baseState.isDirectory())) {
    throw new Error(
      ".patchworks-rejects must be a real directory (symbolic links are not allowed)",
    );
  }
  if (await pathState(path.join(base, commit))) {
    throw new Error(
      `Refusing to overwrite existing conflict artifacts for ${commit}`,
    );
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

export async function preparePatchPaths(
  workspace: string,
  patchPaths: readonly string[],
  nextCommit: string,
  gitRunner: GitRunner,
  gitlinkPaths: ReadonlySet<string> = new Set(),
): Promise<PreparedPatchPath[]> {
  await assertConflictDestination(workspace, nextCommit);
  const prepared: PreparedPatchPath[] = [];

  const paths = new Set(patchPaths);
  for (const relativePath of paths) {
    const target = resolveSafePath(workspace, relativePath);
    await assertSafeAncestors(workspace, target);
    const targetState = await pathState(target);
    const tracked = await gitRunner([
      "--literal-pathspecs",
      "ls-files",
      "-z",
      "--",
      relativePath,
    ]);
    const trackedPaths = new Set(tracked.stdout.split("\0").filter(Boolean));
    const wasTracked = trackedPaths.has(relativePath);
    const replacesDirectory =
      !wasTracked &&
      targetState?.isDirectory() &&
      await directoryContainsOnlyPatchedFiles(workspace, relativePath, trackedPaths, paths);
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
): Promise<void> {
  const ordinaryPaths = preparedPaths.filter(({ isGitlink }) => !isGitlink);
  for (let index = 0; index < ordinaryPaths.length; index += 200) {
    await gitRunner([
      "--literal-pathspecs",
      "reset",
      "--mixed",
      "--quiet",
      "HEAD",
      "--",
      ...ordinaryPaths.slice(index, index + 200).map(({ path }) => path),
    ]);
  }
  // Adding a replacement with intent-to-add would stage the removed children.
  await markNewFilesForReview(
    workspace,
    ordinaryPaths
      .filter(({ wasTracked, replacesDirectory }) => !wasTracked && !replacesDirectory)
      .map(({ path }) => path),
    gitRunner,
  );
}

async function createConflictArtifacts(
  workspace: string,
  patchFile: string,
  commit: string,
  preparedPaths: readonly PreparedPatchPath[],
  recovery?: PatchRecovery,
): Promise<{ fullPatch: string; rejectArtifacts: string[] }> {
  const base = path.join(workspace, ".patchworks-rejects");
  const directory = path.join(base, commit);
  if (await mkdir(base, { recursive: true, mode: 0o755 })) {
    recovery?.artifactDirectories.push(path.relative(workspace, base));
  }
  const baseState = await lstat(base);
  if (baseState.isSymbolicLink() || !baseState.isDirectory()) {
    throw new Error(
      ".patchworks-rejects must be a real directory (symbolic links are not allowed)",
    );
  }
  await mkdir(directory, { mode: 0o755 });
  recovery?.artifactDirectories.push(path.relative(workspace, directory));

  const fullPatchPath = path.join(directory, "template.patch");
  await copyFile(patchFile, fullPatchPath, constants.COPYFILE_EXCL);
  const fullPatch = path.relative(workspace, fullPatchPath);
  recovery?.artifactFiles.push(fullPatch);
  const rejectArtifacts: string[] = [];

  for (const prepared of preparedPaths) {
    const source = `${resolveSafePath(workspace, prepared.path)}.rej`;
    await assertSafeAncestors(workspace, source);
    const sourceState = await pathState(source);
    if (!sourceState) {
      continue;
    }
    if (sourceState.isSymbolicLink() || !sourceState.isFile()) {
      throw new Error(`Git produced an unsafe reject path: ${prepared.path}.rej`);
    }

    const destination = resolveSafePath(
      workspace,
      path.join(
        ".patchworks-rejects",
        commit,
        "files",
        `${prepared.path}.rej`,
      ),
    );
    await assertSafeAncestors(workspace, destination);
    const parent = path.dirname(destination);
    const firstCreated = await mkdir(parent, { recursive: true, mode: 0o755 });
    if (firstCreated && recovery) {
      let created = parent;
      while (created !== firstCreated) {
        recovery.artifactDirectories.push(path.relative(workspace, created));
        created = path.dirname(created);
      }
      recovery.artifactDirectories.push(path.relative(workspace, firstCreated));
    }
    await rename(source, destination);
    const reject = path.relative(workspace, destination);
    rejectArtifacts.push(reject);
    recovery?.artifactFiles.push(reject);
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
  recovery?: PatchRecovery,
): Promise<PatchApplicationResult> {
  const replacement = preparedPaths.find(({ replacesDirectory }) => replacesDirectory);
  if (replacement && !recovery) {
    throw new Error(
      `Directory-to-file replacement at ${replacement.path} requires update recovery.`,
    );
  }
  const commonArguments = ["--binary", "--whitespace=nowarn", patchFile];
  const check = await gitRunner(
    ["apply", "--check", "--index", ...commonArguments],
    { allowFailure: true },
  );

  if (check.code === 0) {
    if (recovery) recovery.mode = "index";
    await gitRunner(["apply", "--index", ...commonArguments]);
    await unstageForReview(workspace, preparedPaths, gitRunner);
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
      stagedPaths: preparedPaths
        .filter(({ isGitlink }) => isGitlink)
        .map(({ path }) => path),
    };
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
      stagedPaths: [],
    };
  }

  // Reject mode can partially remove files before a directory replacement fails.
  if (replacement) {
    throw new Error(
      `Cannot safely apply the directory-to-file replacement at ${replacement.path}. Resolve the patch conflict before retrying.`,
    );
  }
  if (recovery) recovery.mode = "reject";
  const result = await gitRunner(
    ["apply", "--reject", ...commonArguments],
    { allowFailure: true },
  );
  const hasGitlink = preparedPaths.some(({ isGitlink }) => isGitlink);
  if (result.code === 0 && !hasGitlink) {
    await markNewFilesForReview(
      workspace,
      preparedPaths.filter(({ wasTracked }) => !wasTracked).map(({ path }) => path),
      gitRunner,
    );
    return {
      alreadyApplied: false,
      hadConflicts: false,
      rejectArtifacts: [],
      stagedPaths: [],
    };
  }

  const artifacts = await createConflictArtifacts(
    workspace,
    patchFile,
    nextCommit,
    preparedPaths,
    recovery,
  );
  await markNewFilesForReview(
    workspace,
    [
      ...preparedPaths
        .filter(({ wasTracked }) => !wasTracked)
        .map(({ path }) => path),
      artifacts.fullPatch,
      ...artifacts.rejectArtifacts,
    ],
    gitRunner,
  );
  const diagnostic = [result.stderr.trim(), result.stdout.trim()]
    .filter(Boolean)
    .join("\n");

  return {
    alreadyApplied: false,
    hadConflicts: true,
    conflictArtifact: artifacts.fullPatch,
    rejectArtifacts: [artifacts.fullPatch, ...artifacts.rejectArtifacts],
    stagedPaths: [],
    ...(diagnostic ? { diagnostic } : {}),
  };
}
