import { randomUUID } from "node:crypto";
import process from "node:process";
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
  diff: string;
  gitlinkPaths: ReadonlySet<string>;
  nextCommit: string;
  patchPaths: readonly string[];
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

function gitlinkPathsFromRawDiff(output: string): Set<string> {
  const records = output.split("\0");
  const gitlinks = new Set<string>();
  for (let index = 0; index < records.length; index += 1) {
    const metadata = records[index];
    if (!metadata?.startsWith(":")) {
      continue;
    }
    const fields = metadata.slice(1).split(" ");
    const filePath = records[index + 1];
    if (!filePath) {
      continue;
    }
    if (fields[0] === "160000" || fields[1] === "160000") {
      gitlinks.add(filePath);
    }
    index += 1;
  }
  return gitlinks;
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
  const pathspec = ["--", ".", ":(exclude).patchworks.json"];
  const [diff, patchPathResult, rawDiff] = await Promise.all([
    gitRunner(
      [
        "diff",
        "--binary",
        "--full-index",
        "--find-renames",
        currentCommit,
        nextCommit,
        ...pathspec,
      ],
      { maxOutputBytes: PATCH_MAX_OUTPUT_BYTES },
    ),
    gitRunner([
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      currentCommit,
      nextCommit,
      ...pathspec,
    ]),
    gitRunner(["diff", "--raw", "--no-renames", "-z", currentCommit, nextCommit, ...pathspec]),
  ]);

  return {
    nextCommit,
    diff: diff.stdout,
    patchPaths: patchPathResult.stdout.split("\0").filter(Boolean),
    gitlinkPaths: gitlinkPathsFromRawDiff(rawDiff.stdout),
  };
}
