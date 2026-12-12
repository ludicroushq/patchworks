import { realpath } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { createGitRunner } from "../core/git.js";
import type { GitRunner } from "../core/git.js";
import { readPatchworksConfig } from "./config.js";
import { buildUpdatePatch, checkUpdatePreconditions, findTemplateUpdate } from "./plan.js";
import { beginUpdateTransaction } from "./recovery.js";
import { describePreparedUpdate, readCommitMessage, upToDateResult } from "./report.js";
import type { PatchworksResult } from "./report.js";

export type { PatchworksResult } from "./report.js";

export type PatchworksRunOptions = {
  gitRunner?: GitRunner;
  onProgress?: (message: string) => void;
  workspace?: string;
  rebase?: boolean;
};

async function repositoryRoot(
  candidate: string,
  injectedRunner?: GitRunner,
): Promise<{ workspace: string; gitRunner: GitRunner }> {
  if (injectedRunner) {
    return { workspace: candidate, gitRunner: injectedRunner };
  }

  const candidateRunner = createGitRunner(candidate);
  const result = await candidateRunner(["rev-parse", "--show-toplevel"], {
    allowFailure: true,
    output: "paths",
  });
  // Git terminates this single path with LF. Spaces and CR belong to the path.
  const root = result.stdout.replace(/\n$/, "");
  if (result.code !== 0 || !root) {
    throw new Error(`Patchworks must run inside a Git working tree (started from ${candidate})`);
  }

  const workspace = await realpath(root);
  return { workspace, gitRunner: createGitRunner(workspace) };
}

export async function runPatchworksUpdate(
  options: PatchworksRunOptions = {},
): Promise<PatchworksResult> {
  const { onProgress } = options;
  const { workspace, gitRunner } = await repositoryRoot(
    path.resolve(options.workspace ?? process.cwd()),
    options.gitRunner,
  );
  const transaction = await beginUpdateTransaction(workspace, gitRunner);

  let result: PatchworksResult;
  try {
    const allowRebase = options.rebase ?? false;
    onProgress?.(`Running Patchworks update from ${workspace}`);
    const configFile = await readPatchworksConfig(workspace);
    const { template, commit } = configFile.config;
    const templateBranch = template.branch ?? "main";
    const templateRepo = template.repository;
    const currentCommit = commit.toLowerCase();
    await checkUpdatePreconditions(gitRunner, templateBranch);

    onProgress?.(`Template repository: ${templateRepo} (branch ${JSON.stringify(templateBranch)})`);
    onProgress?.(`Current template commit: ${currentCommit.slice(0, 12)}`);
    onProgress?.("Fetching template history...");

    const update = await findTemplateUpdate(
      gitRunner,
      { templateBranch, templateRepo, currentCommit },
      allowRebase,
      transaction.trackTemporaryRef,
    );
    if (update) {
      const { nextCommit, rebased } = update;
      onProgress?.(
        `${rebased ? "Rebasing template history" : "Next template commit"}: ${currentCommit.slice(0, 12)} -> ${nextCommit.slice(0, 12)}`,
      );

      const metadata = await readCommitMessage(gitRunner, nextCommit);
      const patch = await buildUpdatePatch(gitRunner, update);
      const patchResult = await transaction.prepareAndApplyPatch(patch);
      await transaction.recordConfig(configFile, nextCommit);
      result = await describePreparedUpdate(
        update,
        metadata,
        patchResult,
        patch.patchPaths,
        gitRunner,
        onProgress,
      );
      onProgress?.(
        result.hadConflicts
          ? "Patchworks prepared the update with conflicts that require review."
          : "Patchworks update prepared successfully.",
      );
    } else {
      onProgress?.("Repository already matches the latest template commit.");
      result = upToDateResult(currentCommit);
    }
  } catch (error) {
    return transaction.rollback(error);
  }

  result.warnings.push(...(await transaction.release()));
  return result;
}
