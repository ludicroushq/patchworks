#!/usr/bin/env node

import { publishUpdate } from "./publisher.mjs";
import {
  appendSummary,
  collectReport,
  guardPublish,
  guardWorkflowChanges,
  parseWorkflowFiles,
  preflight,
  runUpdate,
  writeCommandFile,
  writeError,
  writeWarning,
} from "./runtime.mjs";

const mode = process.argv[2] ?? "";

function githubContext() {
  const { PATCHWORKS_API_URL, PATCHWORKS_BRANCH, PATCHWORKS_REPOSITORY, PATCHWORKS_TOKEN } =
    process.env;
  return {
    apiUrl: PATCHWORKS_API_URL || "https://api.github.com",
    branch: PATCHWORKS_BRANCH || "patchworks/update",
    repository: PATCHWORKS_REPOSITORY || "",
    token: PATCHWORKS_TOKEN || "",
  };
}

async function main() {
  switch (mode) {
    case "preflight": {
      const { PATCHWORKS_CUSTOM_TOKEN, GITHUB_OUTPUT } = process.env;
      const result = await preflight({
        ...githubContext(),
        customToken: PATCHWORKS_CUSTOM_TOKEN === "true",
      });
      writeCommandFile(GITHUB_OUTPUT, result.outputs);
      if (result.message) {
        if (result.blocked) writeError(result.message);
        else if (result.outputs.skip === "true") console.log(result.message);
        else writeWarning(result.message);
      }
      if (result.blocked) process.exitCode = 1;
      return;
    }

    case "update": {
      const {
        GITHUB_OUTPUT,
        PATCHWORKS_ACTION_PATH,
        PATCHWORKS_PACKAGE,
        PATCHWORKS_SERVER_URL,
        PATCHWORKS_TOKEN,
        PATCHWORKS_WORKSPACE,
      } = process.env;
      const { resolvedPackage } = runUpdate({
        actionPath: PATCHWORKS_ACTION_PATH || "",
        githubOutput: GITHUB_OUTPUT,
        packageSpec: PATCHWORKS_PACKAGE || "",
        serverUrl: PATCHWORKS_SERVER_URL || "https://github.com",
        token: PATCHWORKS_TOKEN || "",
        workspace: PATCHWORKS_WORKSPACE || process.cwd(),
      });
      console.log(`Executed ${resolvedPackage}`);
      return;
    }

    case "collect": {
      const { PATCHWORKS_REPORT, PATCHWORKS_WORKSPACE, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } =
        process.env;
      const result = collectReport({
        reportPath: PATCHWORKS_REPORT || "",
        workspace: PATCHWORKS_WORKSPACE || process.cwd(),
      });
      writeCommandFile(GITHUB_OUTPUT, result.outputs);
      appendSummary(GITHUB_STEP_SUMMARY, result.summary);
      if (result.outputs.had_conflicts === "true") {
        writeWarning(
          "Patchworks produced reject artifacts. Resolve and remove every legacy .rej file and the current .patchworks-rejects/<commit>/ artifact tree before merging the pull request.",
        );
      }
      return;
    }

    case "guard-workflows": {
      const { PATCHWORKS_CUSTOM_TOKEN, PATCHWORKS_WORKFLOW_FILES_JSON } = process.env;
      const result = guardWorkflowChanges({
        customToken: PATCHWORKS_CUSTOM_TOKEN === "true",
        workflowFiles: parseWorkflowFiles(PATCHWORKS_WORKFLOW_FILES_JSON || "[]"),
      });
      if (result.blocked) {
        writeError(result.message);
        process.exitCode = 1;
      }
      return;
    }

    case "guard-publish": {
      await guardPublish({
        ...githubContext(),
        expectedBranch: process.env["PATCHWORKS_EXPECTED_BRANCH"] || "",
      });
      return;
    }

    case "publish": {
      const {
        GITHUB_OUTPUT,
        PATCHWORKS_AUTHOR,
        PATCHWORKS_BASE,
        PATCHWORKS_PR_BODY,
        PATCHWORKS_COMMIT_MESSAGE,
        PATCHWORKS_COMMITTER,
        PATCHWORKS_EXPECTED_BRANCH,
        PATCHWORKS_EXPECTED_PATHS_DIGEST,
        PATCHWORKS_REJECT_FILES_JSON,
        PATCHWORKS_SERVER_URL,
        PATCHWORKS_PR_TITLE,
        PATCHWORKS_WORKSPACE,
      } = process.env;
      const outputs = await publishUpdate({
        ...githubContext(),
        author: PATCHWORKS_AUTHOR || "",
        base: PATCHWORKS_BASE || "",
        body: PATCHWORKS_PR_BODY || "",
        commitMessage: PATCHWORKS_COMMIT_MESSAGE || "",
        committer: PATCHWORKS_COMMITTER || "",
        expectedBranch: PATCHWORKS_EXPECTED_BRANCH || "",
        expectedPathsDigest: PATCHWORKS_EXPECTED_PATHS_DIGEST || "",
        rejectFiles: parseWorkflowFiles(PATCHWORKS_REJECT_FILES_JSON || "[]"),
        serverUrl: PATCHWORKS_SERVER_URL || "https://github.com",
        title: PATCHWORKS_PR_TITLE || "",
        workspace: PATCHWORKS_WORKSPACE || process.cwd(),
      });
      writeCommandFile(GITHUB_OUTPUT, outputs);
      return;
    }

    default:
      throw new Error(`Unknown Patchworks action mode: ${mode || "(missing)"}`);
  }
}

try {
  await main();
} catch (error) {
  writeError(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
