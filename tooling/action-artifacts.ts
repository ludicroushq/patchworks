import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

type ActionFixture = {
  directory: string;
  project: string;
  tarball: string;
  nextCommit: string;
  repositoryRoot: string;
};

type RunCommand = (
  command: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
) => Promise<unknown>;

export async function verifyAction(
  { directory, project, tarball, nextCommit, repositoryRoot }: ActionFixture,
  run: RunCommand,
) {
  const entrypoint = join(repositoryRoot, "action", "entrypoint.mjs");
  const output = join(directory, "github-output");
  const branch = "patchworks/update";
  const existingPull = "https://github.example/fixture/project/pull/1";
  let branchExists = false;
  let pullExists = false;
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      const state = searchParams.get("state");
      requests += 1;
      if (
        request.method !== "GET" ||
        request.headers.get("authorization") !== "Bearer fixture-token"
      ) {
        return new Response(null, { status: 403 });
      }
      if (
        pathname === "/repos/fixture/project/pulls" &&
        searchParams.get("head") === `fixture:${branch}`
      ) {
        if (state === "open") {
          if (requests === 1) {
            return Response.json(
              { message: "Temporary gateway error" },
              { status: 502, headers: { "retry-after": "0" } },
            );
          }
          return Response.json(pullExists ? [{ html_url: existingPull }] : []);
        }
        if (state === "closed") return Response.json([]);
      }
      if (pathname === `/repos/fixture/project/git/ref/heads/${branch}`) {
        return branchExists
          ? Response.json({ object: { sha: nextCommit } })
          : new Response(null, { status: 404 });
      }
      return new Response(null, { status: 400 });
    },
  });

  async function runAction(
    mode: string,
    options: { env?: NodeJS.ProcessEnv; expectedError?: string } = {},
  ) {
    await writeFile(output, "");
    try {
      await run(["node", entrypoint, mode], directory, {
        ...process.env,
        TMPDIR: directory,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: join(directory, "github-summary"),
        PATCHWORKS_ACTION_PATH: repositoryRoot,
        PATCHWORKS_API_URL: server.url.href,
        PATCHWORKS_BRANCH: branch,
        PATCHWORKS_CUSTOM_TOKEN: "false",
        PATCHWORKS_PACKAGE: `file:${tarball}`,
        PATCHWORKS_REPOSITORY: "fixture/project",
        PATCHWORKS_TOKEN: "fixture-token",
        PATCHWORKS_WORKSPACE: project,
        ...options.env,
      });
      assert(!options.expectedError, `Action ${mode} should have failed`);
    } catch (error) {
      if (
        !options.expectedError ||
        !(error instanceof Error) ||
        !error.message.includes(options.expectedError)
      ) {
        throw error;
      }
    }
    const contents = await readFile(output, "utf8");
    return new Map(
      [...contents.matchAll(/^(\w+)<<(patchworks_[a-f0-9]+)\n([\s\S]*?)\n\2$/gm)]
        .map(([, name, , value]) => [name, value]),
    );
  }

  try {
    const preflight = await runAction("preflight");
    assert(preflight.get("skip") === "false", "Action should prepare a new update");
    const snapshot = preflight.get("branch_snapshot");
    assert(snapshot === "absent", "Action preflight should record the empty update ref");

    const update = await runAction("update");
    const report = update.get("report_path");
    assert(report, "Action update should produce a report");
    const collected = await runAction("collect", { env: { PATCHWORKS_REPORT: report } });
    assert(
      collected.get("status") === "conflicts" && collected.get("has_rejects") === "true",
      "Action should collect the packed CLI update with its conflicts",
    );
    assert(
      collected.get("next_commit") === nextCommit,
      "Action collected the wrong template commit",
    );
    assert(
      collected.get("pr_body")?.includes(`.patchworks-rejects/${nextCommit}/files/sample.txt.rej`),
      "Action should put reject artifact paths in the PR body",
    );
    const workflowFiles = collected.get("workflow_files_json");
    assert(
      workflowFiles === '[".github/workflows/template-ci.yml"]',
      "Action should collect workflow paths from Git",
    );
    await runAction("guard-workflows", {
      env: { PATCHWORKS_WORKFLOW_FILES_JSON: workflowFiles },
      expectedError: "GITHUB_TOKEN cannot push",
    });
    await runAction("guard-workflows", {
      env: { PATCHWORKS_CUSTOM_TOKEN: "true", PATCHWORKS_WORKFLOW_FILES_JSON: workflowFiles },
    });
    await runAction("guard-publish", { env: { PATCHWORKS_EXPECTED_BRANCH: snapshot } });

    // Model the remote state left by a successful push whose PR creation failed.
    branchExists = true;
    await runAction("guard-publish", {
      env: { PATCHWORKS_EXPECTED_BRANCH: snapshot },
      expectedError: "changed after preflight",
    });
    const interrupted = await runAction("preflight", {
      expectedError: "without an open pull request",
    });
    assert(interrupted.get("status") === "blocked", "Action should stop at the orphan branch");

    pullExists = true;
    const beforeRerun = requests;
    const rerun = await runAction("preflight");
    assert(
      rerun.get("skip") === "true" && rerun.get("pull_request_url") === existingPull,
      "Action should skip the existing PR",
    );
    assert(
      requests === beforeRerun + 1,
      "Action should stop its lookups after it finds the open PR",
    );
    console.log("Verified the Action entrypoint with the packed CLI, local Git and a stub GitHub API.");
  } finally {
    await server.stop(true);
  }
}
