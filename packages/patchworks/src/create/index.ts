import { commitControlFiles } from "./control-files.js";
import {
  createStagingDirectory,
  prepareDestination,
  promoteRepository,
  removeStagingDirectory,
} from "./destination.js";
import { createPatchworksCommitEnv } from "./git.js";
import { resolveRepositoryLocation, validateRepository } from "./repository-input.js";
import {
  cloneTemplate,
  commitTemplateSnapshot,
  detectDefaultBranch,
  pruneTemplateHistory,
  validateBranch,
} from "./template.js";

export type CreateRepositoryOptions = {
  branch?: string;
  cwd: string;
  destination: string;
  env: NodeJS.ProcessEnv;
  onProgress?: (message: string) => void;
  repoUrl: string;
};

export type CreateRepositoryResult = {
  branch: string;
  destination: string;
  initialCommit: string;
  templateCommit: string;
};

export async function createRepository(
  options: CreateRepositoryOptions,
): Promise<CreateRepositoryResult> {
  const { cwd, env } = options;
  validateRepository(options.repoUrl);
  const repository = resolveRepositoryLocation(options.repoUrl, cwd);
  const target = await prepareDestination(options.destination, cwd);
  const { destination, parentDirectory } = target;

  let branch = options.branch;
  if (branch === undefined) {
    options.onProgress?.(`Detecting the default branch for ${options.repoUrl}...`);
    const detectedBranch = await detectDefaultBranch(repository, parentDirectory, env);
    branch = detectedBranch ?? "main";
    if (!detectedBranch) {
      options.onProgress?.("Could not detect the default branch; falling back to main.");
    }
  }
  await validateBranch(branch, parentDirectory);

  const commitEnv = await createPatchworksCommitEnv(cwd, env);

  const stagingDirectory = await createStagingDirectory(parentDirectory);

  try {
    options.onProgress?.(`Cloning ${options.repoUrl} (branch: ${branch}) into ${destination}...`);
    await cloneTemplate(repository, branch, stagingDirectory, {
      cwd: parentDirectory,
      env,
    });

    const { initialCommit, templateCommit } = await commitTemplateSnapshot(
      stagingDirectory,
      commitEnv,
    );
    await commitControlFiles(
      stagingDirectory,
      repository,
      branch,
      templateCommit,
      initialCommit,
      commitEnv,
    );
    await pruneTemplateHistory(stagingDirectory, commitEnv);
    await promoteRepository(stagingDirectory, target);

    return {
      branch,
      destination,
      initialCommit,
      templateCommit,
    };
  } catch (error) {
    await removeStagingDirectory(stagingDirectory, error);
    throw error;
  }
}
