import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import path from "node:path";

import { version } from "../../package.json";
import { isErrnoException, pathState } from "../core/filesystem.js";
import { runGit } from "./git.js";

const CONFIG_PATH = ".patchworks.json";
const WORKFLOW_PATH = ".github/workflows/patchworks.yaml";

type TreeEntry = {
  mode: string;
};

function parseTreeEntries(output: string): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>();
  for (const record of output.split("\0")) {
    if (record.length === 0) {
      continue;
    }
    const tab = record.indexOf("\t");
    if (tab === -1) {
      continue;
    }
    const metadata = record.slice(0, tab).split(" ");
    const entryPath = record.slice(tab + 1);
    const mode = metadata[0];
    if (mode) {
      entries.set(entryPath, { mode });
    }
  }
  return entries;
}

async function assertFilesystemDirectoryOrMissing(
  directory: string,
  displayPath: string,
): Promise<void> {
  const state = await pathState(directory);
  if (!state) {
    return;
  }
  if (state.isSymbolicLink()) {
    throw new Error(
      `Template path '${displayPath}' is a symbolic link; Patchworks will not write through it.`,
    );
  }
  if (!state.isDirectory()) {
    throw new Error(`Template path '${displayPath}' must be a directory for Patchworks setup.`);
  }
}

export async function assertControlPathsAvailable(
  repository: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const output = await runGit(
    ["ls-tree", "-z", "HEAD", "--", CONFIG_PATH, ".github", ".github/workflows", WORKFLOW_PATH],
    { cwd: repository, env },
  );
  const entries = parseTreeEntries(output);

  if (entries.has(CONFIG_PATH)) {
    throw new Error(`Template already contains '${CONFIG_PATH}'; refusing to overwrite it.`);
  }
  if (entries.has(WORKFLOW_PATH)) {
    throw new Error(`Template already contains '${WORKFLOW_PATH}'; refusing to overwrite it.`);
  }

  for (const directory of [".github", ".github/workflows"] as const) {
    const entry = entries.get(directory);
    if (entry && entry.mode !== "040000") {
      throw new Error(
        `Template path '${directory}' is not a directory; refusing to write through it.`,
      );
    }
    await assertFilesystemDirectoryOrMissing(path.join(repository, directory), directory);
  }

  if (await pathState(path.join(repository, CONFIG_PATH))) {
    throw new Error(`Template already contains '${CONFIG_PATH}'; refusing to overwrite it.`);
  }
  if (await pathState(path.join(repository, WORKFLOW_PATH))) {
    throw new Error(`Template already contains '${WORKFLOW_PATH}'; refusing to overwrite it.`);
  }
}

async function ensureRealDirectory(directory: string): Promise<void> {
  const state = await pathState(directory);
  if (state) {
    if (state.isSymbolicLink() || !state.isDirectory()) {
      throw new Error(`Refusing to write through '${directory}'.`);
    }
    return;
  }

  try {
    await mkdir(directory);
  } catch (error) {
    if (!isErrnoException(error) || error.code !== "EEXIST") {
      throw error;
    }
    const racedState = await pathState(directory);
    if (!racedState || racedState.isSymbolicLink() || !racedState.isDirectory()) {
      throw new Error(`Refusing to write through '${directory}'.`, { cause: error });
    }
  }
}

async function writeNewFile(filePath: string, contents: string): Promise<void> {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const handle = await open(
    filePath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow,
    0o644,
  );
  try {
    await handle.writeFile(contents, "utf8");
  } finally {
    await handle.close();
  }
}

async function addControlBlob(
  repository: string,
  relativePath: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const object = await runGit(["hash-object", "-w", "--no-filters", "--", relativePath], {
    cwd: repository,
    env,
  });
  await runGit(["update-index", "--add", "--cacheinfo", `100644,${object},${relativePath}`], {
    cwd: repository,
    env,
  });
}

export function buildPatchworksWorkflow(actionVersion: string): string {
  return `name: Patchworks

on:
  workflow_dispatch:
  schedule:
    - cron: "0 0 * * *"

permissions:
  contents: write
  pull-requests: write

concurrency:
  group: patchworks-\${{ github.repository }}
  cancel-in-progress: false

jobs:
  patchworks:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      # Use a GitHub App token or fine-grained PAT as PATCHWORKS_TOKEN when:
      # - the template is private and cross-repository (template Contents read),
      # - updates may change .github/workflows (Workflows write access), or
      # - Patchworks pull requests must trigger normal CI without approval
      #   (GITHUB_TOKEN-created runs are approval-gated).
      # The token also needs Contents and Pull requests write on this repository.
      - name: Update from template
        uses: ludicroushq/patchworks@v${actionVersion}
        with:
          token: \${{ secrets.PATCHWORKS_TOKEN }}
`;
}

export async function commitControlFiles(
  stagingDirectory: string,
  templateRepository: string,
  branch: string,
  templateCommit: string,
  initialCommit: string,
  commitEnv: NodeJS.ProcessEnv,
): Promise<void> {
  const config = {
    version,
    template: {
      repository: templateRepository,
      branch,
    },
    commit: templateCommit,
  };
  await writeNewFile(
    path.join(stagingDirectory, CONFIG_PATH),
    `${JSON.stringify(config, null, 2)}\n`,
  );
  await ensureRealDirectory(path.join(stagingDirectory, ".github"));
  await ensureRealDirectory(path.join(stagingDirectory, ".github", "workflows"));
  await writeNewFile(path.join(stagingDirectory, WORKFLOW_PATH), buildPatchworksWorkflow(version));

  await addControlBlob(stagingDirectory, CONFIG_PATH, commitEnv);
  await addControlBlob(stagingDirectory, WORKFLOW_PATH, commitEnv);
  const configuredTree = await runGit(["write-tree"], {
    cwd: stagingDirectory,
    env: commitEnv,
  });
  const configuredCommit = await runGit(
    ["commit-tree", configuredTree, "-p", initialCommit, "-m", "Configure Patchworks"],
    { cwd: stagingDirectory, env: commitEnv },
  );
  await runGit(["reset", "--hard", configuredCommit], {
    cwd: stagingDirectory,
    env: commitEnv,
  });
}
