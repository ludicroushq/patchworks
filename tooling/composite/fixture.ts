import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { base, branch, git, repository, run, serverUrl } from "./runner";
import { isRecord, isStringArray } from "./validation";

export const branchRef = `refs/heads/${branch}`;
export const pullUrl = `${serverUrl}/${repository}/pull/7`;
export const workflowFile = ".github/workflows/fixture.yml";
export const templateSubject = "Update fixture template";
export const templateBody = "Template commit body for the composite workflow.\n\nSecond paragraph.";
const gitlink = "item";

type FixtureOptions = {
  change:
    | "none"
    | "clean"
    | "conflict"
    | "workflow"
    | "workflow-rename"
    | "late-edit"
    | "unignore-reject"
    | "directory-replace"
    | "gitlink-file"
    | "gitlink-update"
    | "gitlink-delete"
    | "gitlink-delete-populated"
    | "gitlink-replace";
  token: string;
  race?: "absent" | "existing";
  failFirstOpenPullRead?: boolean;
  pullCreationFailure?: "before-create" | "after-create";
};

type PullRequest = { head: string; base: string; title: string; body: string };
type TransportEvent =
  | { command: "competing push"; code: number }
  | { command: "push" | "ls-remote"; code: number | null; args: string[]; stderr: string };

function parseTransportEvent(line: string): TransportEvent {
  const event: unknown = JSON.parse(line);
  assert.ok(isRecord(event), `Invalid fixture Git transport event: ${line}`);
  const { command, code, args, stderr } = event;
  if (command === "competing push") {
    assert.ok(typeof code === "number", `Invalid fixture Git transport code: ${line}`);
    return { command, code };
  }
  assert.ok(
    (command === "push" || command === "ls-remote") &&
      (typeof code === "number" || code === null) &&
      isStringArray(args) &&
      typeof stderr === "string",
    `Invalid fixture Git transport event: ${line}`,
  );
  return { command, code, args, stderr };
}

async function commit(cwd: string, env: NodeJS.ProcessEnv, message: string, body?: string) {
  await git(cwd, env, "add", "--all");
  await git(
    cwd,
    env,
    "-c",
    "user.name=Patchworks Fixture",
    "-c",
    "user.email=git@patchworks.invalid",
    "commit",
    "-m",
    message,
    ...(body ? ["-m", body] : []),
  );
  return git(cwd, env, "rev-parse", "HEAD");
}

export async function createFixture(root: string, env: NodeJS.ProcessEnv, options: FixtureOptions) {
  const template = join(root, "template");
  const project = join(root, "project");
  const remote = join(root, "project.git");
  const transportLog = join(root, "transport.jsonl");
  const checkoutFiles: Record<string, string> = {};
  await writeFile(transportLog, "");
  await Promise.all(
    [template, project].map(async (directory) => {
      await mkdir(directory);
      await git(directory, env, "init", "--initial-branch", base);
    }),
  );

  async function addWorkflow(directory: string) {
    await mkdir(join(directory, ".github", "workflows"), { recursive: true });
    await writeFile(join(directory, workflowFile), "name: Fixture workflow\non: [push]\n");
  }

  if (options.change === "workflow-rename") {
    await Promise.all([template, project].map(addWorkflow));
  } else if (options.change === "unignore-reject") {
    checkoutFiles["local.rej"] = "local content\n";
    await Promise.all(
      [template, project].map((directory) => writeFile(join(directory, ".gitignore"), "*.rej\n")),
    );
  } else if (options.change === "directory-replace") {
    await Promise.all(
      [template, project].map(async (directory) => {
        await mkdir(join(directory, "item", "nested"), { recursive: true });
        await writeFile(join(directory, "item", "nested", "child"), "original\n");
      }),
    );
  } else if (options.change.startsWith("gitlink-")) {
    const dependency = join(root, "dependency");
    await mkdir(dependency);
    await git(dependency, env, "init", "--initial-branch", base);
    await writeFile(join(dependency, "dependency.txt"), "version one\n");
    const pointer = await commit(dependency, env, "Initial dependency");
    await Promise.all(
      [template, project].map(async (directory) => {
        await mkdir(join(directory, gitlink));
        await git(
          directory,
          env,
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${pointer},${gitlink}`,
        );
      }),
    );
  }

  await writeFile(join(template, "sample.txt"), "version one\n");
  const current = await commit(template, env, "Initial fixture template");
  let next = current;
  if (options.change === "workflow") {
    await addWorkflow(template);
  } else if (options.change === "workflow-rename") {
    await git(template, env, "mv", workflowFile, "retired.txt");
  } else if (options.change === "late-edit") {
    await writeFile(join(template, "upstream.txt"), "upstream\n");
  } else if (options.change === "unignore-reject") {
    await writeFile(join(template, ".gitignore"), "*.log\n");
  } else if (options.change === "directory-replace") {
    await rm(join(template, "item"), { recursive: true });
    await writeFile(join(template, "item"), "replacement\n");
    await writeFile(join(template, "fixture.rej"), "ordinary template data\n");
  } else if (options.change === "gitlink-update") {
    const dependency = join(root, "dependency");
    await writeFile(join(dependency, "dependency.txt"), "version two\n");
    const pointer = await commit(dependency, env, "Updated dependency");
    await git(template, env, "update-index", "--cacheinfo", `160000,${pointer},${gitlink}`);
  } else if (
    options.change === "gitlink-delete" ||
    options.change === "gitlink-delete-populated" ||
    options.change === "gitlink-replace" ||
    options.change === "gitlink-file"
  ) {
    await git(template, env, "update-index", "--force-remove", "--", gitlink);
    const target = join(template, gitlink);
    await rm(target, { recursive: true });
    if (options.change === "gitlink-file") await writeFile(target, "replaced pointer\n");
    if (options.change === "gitlink-replace") {
      await mkdir(join(target, "nested"), { recursive: true });
      await writeFile(join(target, "child.txt"), "first replacement\n");
      await writeFile(join(target, "nested", "file\nname.txt"), "second replacement\n");
    }
  } else if (options.change !== "none") {
    await writeFile(join(template, "sample.txt"), "version two\n");
  }
  if (options.change !== "none") next = await commit(template, env, templateSubject, templateBody);

  await writeFile(
    join(project, "sample.txt"),
    options.change === "conflict" ? "consumer's own version\n" : "version one\n",
  );
  await writeFile(
    join(project, ".patchworks.json"),
    JSON.stringify({
      version: "0.1.3",
      template: { branch: base, repository: template },
      commit: current,
    }),
  );
  const baseCommit = await commit(project, env, "Initial fixture project");
  await git(root, env, "clone", "--bare", project, remote);

  const mergedHead = options.race === "existing" ? baseCommit : undefined;
  if (mergedHead) await git(remote, env, "update-ref", branchRef, mergedHead);

  let competingCommit: string | undefined;
  if (options.race) {
    await writeFile(join(project, "competing.txt"), "ordinary contributor commit\n");
    competingCommit = await commit(project, env, "Contributor update");
  }

  const fixtureEnv = {
    ...env,
    PATCHWORKS_FIXTURE_REMOTE: remote,
    PATCHWORKS_FIXTURE_REF: branchRef,
    PATCHWORKS_FIXTURE_TRANSPORT_LOG: transportLog,
    ...(options.race ? { PATCHWORKS_FIXTURE_COMPETITOR: project } : {}),
  };
  async function readRef(ref = branchRef) {
    const result = await run(["git", "rev-parse", "--verify", "--quiet", ref], remote, fixtureEnv);
    if (result.code === 1 && !result.stderr) return undefined;
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.trim();
  }
  async function readTransport(): Promise<TransportEvent[]> {
    return (await readFile(transportLog, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map(parseTransportEvent);
  }

  const pulls: PullRequest[] = [];
  const apiErrors: unknown[] = [];
  const requests: string[] = [];
  let failOpenPullRead = options.failFirstOpenPullRead;
  let openPull: object | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      try {
        assert.equal(request.headers.get("authorization"), `Bearer ${options.token}`);
        const url = new URL(request.url);
        const path = decodeURIComponent(url.pathname);
        if (request.method === "GET" && path === `/repos/${repository}/git/ref/heads/${branch}`) {
          requests.push("branch");
          const sha = await readRef();
          return sha
            ? Response.json({ object: { sha } })
            : Response.json({ message: "Not found" }, { status: 404 });
        }
        assert.equal(path, `/repos/${repository}/pulls`, "Unexpected fixture API path");
        if (request.method === "GET") {
          assert.equal(url.searchParams.get("head"), `fixtures:${branch}`);
          const state = url.searchParams.get("state");
          if (url.searchParams.has("base")) {
            assert.equal(url.searchParams.get("base"), base);
            assert.equal(state, "open");
            requests.push("pulls:open:base");
          } else {
            requests.push(`pulls:${state}`);
          }
          if (state === "open") {
            if (failOpenPullRead) {
              failOpenPullRead = false;
              return Response.json({ message: "Service Unavailable" }, { status: 503 });
            }
            return Response.json(openPull ? [openPull] : []);
          }
          assert.equal(state, "closed");
          return Response.json(
            mergedHead ? [{ merged_at: "2026-01-01T00:00:00Z", head: { sha: mergedHead } }] : [],
          );
        }

        assert.equal(request.method, "POST");
        requests.push("create pull");
        const payload: unknown = await request.json();
        assert.ok(isRecord(payload), "Expected a fixture PR object");
        const { head, base: baseBranch, title, body } = payload;
        assert.strictEqual(head, branch);
        assert.strictEqual(baseBranch, base);
        assert.ok(typeof title === "string" && title.trim(), "Expected a fixture PR title");
        assert.ok(typeof body === "string" && body.trim(), "Expected a fixture PR body");
        assert.equal(openPull, undefined, "Unexpected duplicate PR creation");
        const sha = await readRef();
        assert.ok(sha, "The branch must be pushed before PR creation");
        pulls.push({ head, base: baseBranch, title, body });
        if (options.pullCreationFailure === "before-create") {
          return Response.json({ message: "Fixture PR creation unavailable" }, { status: 503 });
        }
        openPull = {
          number: 7,
          state: "open",
          html_url: pullUrl,
          head: { ref: branch, sha, repo: { full_name: repository } },
          base: { ref: base, repo: { full_name: repository } },
        };
        if (options.pullCreationFailure === "after-create") {
          return Response.json(
            { message: "Fixture PR acknowledgement unavailable" },
            { status: 503 },
          );
        }
        return Response.json(openPull, { status: 201 });
      } catch (error) {
        apiErrors.push(error);
        return Response.json({ message: "Unexpected fixture request" }, { status: 500 });
      }
    },
  });

  return {
    env: fixtureEnv,
    checkoutFiles,
    populatedGitlink:
      options.change === "gitlink-delete-populated"
        ? { path: gitlink, repository: join(root, "dependency") }
        : undefined,
    remote,
    template,
    baseCommit,
    competingCommit,
    current,
    next,
    mergedHead,
    apiUrl: server.url.href,
    apiErrors,
    requests,
    pulls,
    readRef,
    readTransport,
    close: () => server.stop(true),
  };
}
