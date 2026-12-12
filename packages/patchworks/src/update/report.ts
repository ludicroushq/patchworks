import type { GitRunner } from "../core/git.js";
import { buildPullRequestBody, toCommitUrl, toCompareUrl } from "./github.js";
import type { PatchApplicationResult } from "./patch.js";
import type { TemplateUpdate } from "./plan.js";
import { listChangedFiles, listStagedFiles } from "./status.js";

type CommitMessage = { subject: string; body: string };

type PatchworksStatus = "up-to-date" | "updated" | "conflicts";

export type PatchworksResult = {
  status: PatchworksStatus;
  hasChanges: boolean;
  hadConflicts: boolean;
  rebased: boolean;
  workflowChanges: boolean;
  changedFiles: string[];
  stagedFiles: string[];
  commitMessage: string;
  prTitle: string;
  prBody: string;
  rejectFiles: string[];
  currentCommit: string;
  nextCommit: string;
  warnings: string[];
};

export async function readCommitMessage(
  gitRunner: GitRunner,
  commit: string,
): Promise<CommitMessage> {
  const result = await gitRunner(["show", "--no-patch", "--format=%s%x00%b", commit]);
  const separator = result.stdout.indexOf("\0");
  if (separator < 0) {
    return { subject: result.stdout.trim(), body: "" };
  }
  return {
    subject: result.stdout.slice(0, separator).trim(),
    body: result.stdout.slice(separator + 1).trim(),
  };
}

export function upToDateResult(commit: string): PatchworksResult {
  return {
    status: "up-to-date",
    hasChanges: false,
    hadConflicts: false,
    rebased: false,
    workflowChanges: false,
    changedFiles: [],
    stagedFiles: [],
    commitMessage: "",
    prTitle: "",
    prBody: "",
    rejectFiles: [],
    currentCommit: commit,
    nextCommit: commit,
    warnings: [],
  };
}

export async function describePreparedUpdate(
  update: TemplateUpdate,
  metadata: CommitMessage,
  patchResult: PatchApplicationResult,
  patchPaths: readonly string[],
  gitRunner: GitRunner,
  onProgress?: (message: string) => void,
): Promise<PatchworksResult> {
  const { templateRepo, templateBranch, currentCommit, nextCommit, rebased } = update;
  // A changed .gitignore can expose unrelated local files. Report only paths
  // from the template change and artifacts this invocation actually created.
  const owned = new Set([".patchworks.json", ...patchPaths, ...patchResult.rejectArtifacts]);
  const changed = await listChangedFiles(gitRunner);
  const stagedFiles = (await listStagedFiles(gitRunner)).filter((file) => owned.has(file));
  const changedFiles = [...new Set([...changed, ...stagedFiles])]
    .filter((file) => owned.has(file))
    .sort((left, right) => left.localeCompare(right));
  const rejectFiles = [...patchResult.rejectArtifacts].sort((left, right) =>
    left.localeCompare(right),
  );
  const hadConflicts = patchResult.hadConflicts;
  const workflowChanges = changedFiles.some((file) => file.startsWith(".github/workflows/"));
  const shortCurrent = currentCommit.slice(0, 7);
  const shortNext = nextCommit.slice(0, 7);
  const commitSummary = rebased
    ? `Patchworks: rebase ${shortCurrent} -> ${shortNext}`
    : `Patchworks: sync ${shortCurrent} -> ${shortNext}`;
  const prTitle = rebased ? `Patchworks rebase: ${shortNext}` : `Patchworks update: ${shortNext}`;
  const warnings = [
    patchResult.alreadyApplied
      ? "The template diff was already present; only the tracking commit changed."
      : undefined,
    stagedFiles.length > 0
      ? `Gitlink changes must remain staged; review them with git diff --cached: ${stagedFiles.join(", ")}`
      : undefined,
    patchResult.diagnostic
      ? `Git reported rejected hunks. Review ${patchResult.conflictArtifact ?? "the reject artifacts"}.`
      : undefined,
  ].filter((warning): warning is string => Boolean(warning));
  // A retained submodule checkout can appear as "path/" after deleting its gitlink.
  if (changed.some((file) => !owned.has(file.replace(/\/$/, "")))) {
    const warning =
      "Patchworks excluded other local changes from this update. Review them separately with git status before staging files.";
    warnings.push(warning);
    onProgress?.(warning);
  }
  const prBody = buildPullRequestBody({
    templateRepo,
    templateBranch,
    currentCommit,
    nextCommit,
    commitSubject: metadata.subject,
    commitBody: metadata.body,
    compareUrl: toCompareUrl(templateRepo, currentCommit, nextCommit),
    commitUrl: toCommitUrl(templateRepo, nextCommit),
    rejectFiles,
    rebased,
  });

  return {
    status: hadConflicts ? "conflicts" : "updated",
    hasChanges: changedFiles.length > 0,
    hadConflicts,
    rebased,
    workflowChanges,
    changedFiles,
    stagedFiles,
    commitMessage: commitSummary,
    prTitle,
    prBody,
    rejectFiles,
    currentCommit,
    nextCommit,
    warnings,
  };
}
