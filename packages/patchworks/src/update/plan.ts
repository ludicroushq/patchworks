import { randomUUID } from "node:crypto";
import process from "node:process";
import { DIFF_ARGS } from "../core/git.js";
import type { CommandResult, GitRunner } from "../core/git.js";
import { describeWorkingTree, isWorkingTreeDirty } from "./status.js";

const PATCH_MAX_OUTPUT_BYTES = 512 * 1024 * 1024;

type TrackedTemplate = {
  templateBranch: string;
  templateRepo: string;
  currentCommit: string;
};

export type TemplateUpdate = TrackedTemplate & {
  nextCommit: string;
  rebased: boolean;
};

export type UpdatePatch = {
  diff: Buffer;
  gitlinkPaths: ReadonlySet<string>;
  nextCommit: string;
  patchPaths: readonly string[];
  removedPaths: ReadonlySet<string>;
  replacedGitlinks: ReadonlySet<string>;
};

async function validateBranch(branch: string, gitRunner: GitRunner): Promise<void> {
  if (
    branch.includes("\0") ||
    branch.includes("\r") ||
    branch.includes("\n") ||
    branch.startsWith("-")
  ) {
    throw new Error(`Invalid template branch: ${JSON.stringify(branch)}`);
  }
  // Preserve the branch checks already used for existing tracking configs.
  const result = await gitRunner(["check-ref-format", "--branch", branch], {
    allowFailure: true,
  });
  if (result.code !== 0) {
    throw new Error(`Invalid template branch: ${JSON.stringify(branch)}`);
  }
}

async function fetchRef(
  gitRunner: GitRunner,
  repository: string,
  source: string,
  destination: string,
): Promise<CommandResult> {
  return gitRunner(
    [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--force",
      repository,
      `+${source}:${destination}`,
    ],
    { allowFailure: true },
  );
}

async function hasCommit(gitRunner: GitRunner, commit: string): Promise<boolean> {
  const result = await gitRunner(["cat-file", "-e", `${commit}^{commit}`], {
    allowFailure: true,
  });
  return result.code === 0;
}

function pathsFromRawDiff(output: string) {
  // With --no-renames -z, each metadata field is followed by exactly one path.
  const records = output.split("\0");
  const patchPaths: string[] = [];
  const gitlinkPaths = new Set<string>();
  const removedPaths = new Set<string>();
  const replacedGitlinks = new Set<string>();
  if (records.pop() !== "") throw new Error("Incomplete raw Git diff");
  for (let index = 0; index < records.length; index += 2) {
    const metadata = records[index];
    const filePath = records[index + 1];
    if (!metadata?.startsWith(":") || !filePath) {
      throw new Error("Invalid path record in raw Git diff");
    }
    const [oldMode, newMode] = metadata.slice(1).split(" ", 2);
    patchPaths.push(filePath);
    if (oldMode === "160000" || newMode === "160000") {
      gitlinkPaths.add(filePath);
    }
    if (newMode === "000000") removedPaths.add(filePath);
    else if (oldMode === "160000" && newMode !== "160000") replacedGitlinks.add(filePath);
  }
  return { patchPaths, gitlinkPaths, removedPaths, replacedGitlinks };
}

export async function checkUpdatePreconditions(
  gitRunner: GitRunner,
  templateBranch: string,
): Promise<void> {
  await validateBranch(templateBranch, gitRunner);
  if (await isWorkingTreeDirty(gitRunner)) {
    const detail = await describeWorkingTree(gitRunner);
    throw new Error(
      `Working tree is not clean before running Patchworks update. Commit, stash, or remove pending changes first.${detail ? `\n\nDirty files:\n${detail}` : ""}`,
    );
  }
}

export async function findTemplateUpdate(
  gitRunner: GitRunner,
  tracked: TrackedTemplate,
  allowRebase: boolean,
  trackTemporaryRef: (reference: string) => void,
): Promise<TemplateUpdate | undefined> {
  const { templateBranch, templateRepo, currentCommit } = tracked;
  const refSuffix = `${process.pid}-${randomUUID()}`;
  const templateRef = `refs/patchworks/template-${refSuffix}`;
  trackTemporaryRef(templateRef);
  const fetchResult = await fetchRef(
    gitRunner,
    templateRepo,
    `refs/heads/${templateBranch}`,
    templateRef,
  );
  if (fetchResult.code !== 0) {
    const detail = fetchResult.stderr.trim() || fetchResult.stdout.trim();
    throw new Error(
      `Unable to fetch template branch ${JSON.stringify(templateBranch)} from ${templateRepo}.${detail ? `\n${detail}` : ""}`,
    );
  }

  const tip = (await gitRunner(["rev-parse", templateRef])).stdout.trim();
  let currentExists = await hasCommit(gitRunner, currentCommit);
  if (!currentExists && allowRebase) {
    const currentRef = `refs/patchworks/current-${refSuffix}`;
    trackTemporaryRef(currentRef);
    const currentFetch = await fetchRef(gitRunner, templateRepo, currentCommit, currentRef);
    currentExists = currentFetch.code === 0;
  }
  if (!currentExists) {
    throw new Error(
      `Tracked template commit ${currentCommit} is unavailable. The template may have rewritten or pruned its history; restore that object or migrate .patchworks.json deliberately before retrying.`,
    );
  }

  if (currentCommit === tip) {
    return undefined;
  }

  const history = (await gitRunner(["rev-list", "--first-parent", templateRef])).stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const currentIndex = history.indexOf(currentCommit);
  const rebased = currentIndex < 0;
  if (rebased && !allowRebase) {
    throw new Error(
      `Tracked template commit ${currentCommit} is not on the first-parent history of ${templateBranch}. The branch may have been rewritten or the commit may come from a merged side branch. Review the new history, then rerun with --rebase to apply the aggregate old-to-new template diff explicitly.`,
    );
  }

  const nextCommit = rebased ? tip : history[currentIndex - 1];
  if (!nextCommit) {
    throw new Error(
      `Unable to determine the next first-parent template commit after ${currentCommit}`,
    );
  }
  return { ...tracked, nextCommit, rebased };
}

export async function buildUpdatePatch(
  gitRunner: GitRunner,
  update: TemplateUpdate,
): Promise<UpdatePatch> {
  const { currentCommit, nextCommit } = update;
  const range = [currentCommit, nextCommit, "--", ".", ":(exclude).patchworks.json"];
  const [diff, rawDiff] = await Promise.all([
    gitRunner(
      [
        ...DIFF_ARGS,
        "--binary",
        "--full-index",
        "--find-renames",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--unified=3",
        "--inter-hunk-context=0",
        ...range,
      ],
      { maxOutputBytes: PATCH_MAX_OUTPUT_BYTES, output: "buffer" },
    ),
    gitRunner([...DIFF_ARGS, "--raw", "--no-renames", "-z", ...range], { output: "paths" }),
  ]);

  return {
    nextCommit,
    diff: diff.stdoutBytes ?? Buffer.from(diff.stdout),
    ...pathsFromRawDiff(rawDiff.stdout),
  };
}
