import { unlink } from "node:fs/promises";
import path from "node:path";

import { isErrnoException } from "../core/filesystem.js";
import { assertControlPathsAvailable } from "./control-files.js";
import { runGit } from "./git.js";
import { hasControlCharacters } from "./repository-input.js";

export async function validateBranch(branch: string, cwd: string): Promise<void> {
  if (
    branch.length === 0 ||
    branch.trim() !== branch ||
    branch === "HEAD" ||
    hasControlCharacters(branch)
  ) {
    throw new Error(`Invalid template branch '${branch}'.`);
  }

  try {
    await runGit(["check-ref-format", `refs/heads/${branch}`], { cwd });
  } catch {
    throw new Error(`Invalid template branch '${branch}'.`);
  }
}

export async function detectDefaultBranch(
  repoUrl: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  try {
    const remote = await runGit(["ls-remote", "--symref", "--", repoUrl, "HEAD"], { cwd, env });
    return remote.match(/^ref: refs\/heads\/(.+)\tHEAD$/m)?.[1] ?? null;
  } catch {
    return null;
  }
}

export async function cloneTemplate(
  repository: string,
  branch: string,
  stagingDirectory: string,
  gitOptions: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<void> {
  await runGit(
    [
      "clone",
      "--depth",
      "1",
      "--single-branch",
      "--no-tags",
      "--branch",
      branch,
      "--",
      repository,
      stagingDirectory,
    ],
    gitOptions,
  );
}

export async function commitTemplateSnapshot(
  stagingDirectory: string,
  commitEnv: NodeJS.ProcessEnv,
): Promise<{ initialCommit: string; templateCommit: string }> {
  const gitOptions = {
    cwd: stagingDirectory,
    env: commitEnv,
  };
  const templateCommit = await runGit(["rev-parse", "HEAD"], gitOptions);
  const templateTree = await runGit(["rev-parse", `${templateCommit}^{tree}`], gitOptions);
  await assertControlPathsAvailable(stagingDirectory, commitEnv);

  const initialCommit = await runGit(
    ["commit-tree", templateTree, "-m", "Initial commit"],
    gitOptions,
  );
  await runGit(["reset", "--hard", initialCommit], gitOptions);
  await runGit(["remote", "remove", "origin"], gitOptions);
  await unlink(path.join(stagingDirectory, ".git", "shallow")).catch((error: unknown) => {
    if (!isErrnoException(error) || error.code !== "ENOENT") {
      throw error;
    }
  });

  return { initialCommit, templateCommit };
}

export async function pruneTemplateHistory(
  stagingDirectory: string,
  commitEnv: NodeJS.ProcessEnv,
): Promise<void> {
  const gitOptions = {
    cwd: stagingDirectory,
    env: commitEnv,
  };
  await runGit(["reflog", "expire", "--expire=now", "--all"], gitOptions);
  await runGit(["gc", "--prune=now", "--quiet"], gitOptions);
}
