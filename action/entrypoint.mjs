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

const mode = process.argv[2];

function githubContext() {
  return {
    apiUrl: process.env.PATCHWORKS_API_URL || "https://api.github.com",
    branch: process.env.PATCHWORKS_BRANCH || "patchworks/update",
    repository: process.env.PATCHWORKS_REPOSITORY || "",
    token: process.env.PATCHWORKS_TOKEN || "",
  };
}

async function main() {
  switch (mode) {
    case "preflight": {
      const result = await preflight({
        ...githubContext(),
        customToken: process.env.PATCHWORKS_CUSTOM_TOKEN === "true",
      });
      writeCommandFile(process.env.GITHUB_OUTPUT, result.outputs);
      if (result.message) {
        if (result.blocked) writeError(result.message);
        else if (result.outputs.skip === "true") console.log(result.message);
        else writeWarning(result.message);
      }
      if (result.blocked) process.exitCode = 1;
      return;
    }

    case "update": {
      const { resolvedPackage } = runUpdate({
        actionPath: process.env.PATCHWORKS_ACTION_PATH || "",
        githubOutput: process.env.GITHUB_OUTPUT,
        packageSpec: process.env.PATCHWORKS_PACKAGE || "",
        serverUrl: process.env.PATCHWORKS_SERVER_URL || "https://github.com",
        token: process.env.PATCHWORKS_TOKEN || "",
        workspace: process.env.PATCHWORKS_WORKSPACE || process.cwd(),
      });
      console.log(`Executed ${resolvedPackage}`);
      return;
    }

    case "collect": {
      const result = collectReport({
        reportPath: process.env.PATCHWORKS_REPORT || "",
        workspace: process.env.PATCHWORKS_WORKSPACE || process.cwd(),
      });
      writeCommandFile(process.env.GITHUB_OUTPUT, result.outputs);
      appendSummary(process.env.GITHUB_STEP_SUMMARY, result.summary);
      if (result.outputs.had_conflicts === "true") {
        writeWarning(
          "Patchworks produced reject artifacts. Resolve and remove every legacy .rej file and the current .patchworks-rejects/<commit>/ artifact tree before merging the pull request.",
        );
      }
      return;
    }

    case "guard-workflows": {
      const result = guardWorkflowChanges({
        customToken: process.env.PATCHWORKS_CUSTOM_TOKEN === "true",
        workflowFiles: parseWorkflowFiles(process.env.PATCHWORKS_WORKFLOW_FILES_JSON || "[]"),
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
        expectedBranch: process.env.PATCHWORKS_EXPECTED_BRANCH || "",
      });
      return;
    }

    case "publish": {
      const outputs = await publishUpdate({
        ...githubContext(),
        author: process.env.PATCHWORKS_AUTHOR || "",
        base: process.env.PATCHWORKS_BASE || "",
        body: process.env.PATCHWORKS_PR_BODY || "",
        commitMessage: process.env.PATCHWORKS_COMMIT_MESSAGE || "",
        committer: process.env.PATCHWORKS_COMMITTER || "",
        expectedBranch: process.env.PATCHWORKS_EXPECTED_BRANCH || "",
        rejectFiles: parseWorkflowFiles(process.env.PATCHWORKS_REJECT_FILES_JSON || "[]"),
        serverUrl: process.env.PATCHWORKS_SERVER_URL || "https://github.com",
        title: process.env.PATCHWORKS_PR_TITLE || "",
        workspace: process.env.PATCHWORKS_WORKSPACE || process.cwd(),
      });
      writeCommandFile(process.env.GITHUB_OUTPUT, outputs);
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
