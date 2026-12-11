import { DIFF_ARGS } from "../core/git.js";
import type { GitRunner } from "../core/git.js";

const STATUS_ARGS = ["status", "--ignore-submodules=none", "--no-renames", "--untracked-files=all"];
const PATH_ARGS = ["--name-only", "--no-renames", "-z", "HEAD", "--"];

function splitNullTerminated(value: string): string[] {
  return value.split("\0").filter(Boolean);
}

export async function isWorkingTreeDirty(gitRunner: GitRunner): Promise<boolean> {
  const result = await gitRunner([...STATUS_ARGS, "--porcelain=v1", "-z"], { output: "paths" });
  return result.stdout.length > 0;
}

export async function describeWorkingTree(gitRunner: GitRunner): Promise<string> {
  const result = await gitRunner([...STATUS_ARGS, "--short"]);
  return result.stdout.trim();
}

export async function listChangedFiles(gitRunner: GitRunner): Promise<string[]> {
  const [tracked, untracked] = await Promise.all([
    gitRunner([...DIFF_ARGS, ...PATH_ARGS], { output: "paths" }),
    gitRunner(["ls-files", "--others", "--exclude-standard", "-z", "--"], { output: "paths" }),
  ]);

  return [
    ...new Set([...splitNullTerminated(tracked.stdout), ...splitNullTerminated(untracked.stdout)]),
  ].sort((left, right) => left.localeCompare(right));
}

export async function listStagedFiles(gitRunner: GitRunner): Promise<string[]> {
  const result = await gitRunner(
    [...DIFF_ARGS, "--cached", "--ita-invisible-in-index", ...PATH_ARGS],
    { output: "paths" },
  );
  return splitNullTerminated(result.stdout).sort((left, right) => left.localeCompare(right));
}
