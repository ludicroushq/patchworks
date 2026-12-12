import assert from "node:assert/strict";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  branchRef,
  createFixture,
  pullUrl,
  templateBody,
  templateSubject,
  workflowFile,
} from "./fixture";
import {
  createEnvironment,
  customToken,
  defaultToken,
  git,
  parseAction,
  runComposite,
} from "./runner";
import { isRecord, isStringArray } from "./validation";

type Fixture = Awaited<ReturnType<typeof createFixture>>;
type Result = Awaited<ReturnType<typeof runComposite>>;

function succeeded({ failure }: Result) {
  assert.equal(
    failure,
    undefined,
    failure && `${failure.step}\n${failure.stdout}\n${failure.stderr}`,
  );
}

function failed({ failure }: Result, step: string, message: RegExp) {
  assert.ok(failure, `Expected ${step} to fail`);
  assert.equal(failure.step, step, `${failure.stdout}\n${failure.stderr}`);
  assert.match(`${failure.stdout}\n${failure.stderr}`, message);
}

async function checkNoPublication(fixture: Fixture) {
  assert.equal(await fixture.readRef(), undefined);
  assert.equal(fixture.pulls.length, 0);
  assert.deepEqual(await fixture.readTransport(), []);
}

async function checkPublication(fixture: Fixture, result: Result) {
  succeeded(result);
  assert.equal(result.outputs["has-changes"], "true");
  assert.equal(result.outputs["current-commit"], fixture.current);
  assert.equal(result.outputs["next-commit"], fixture.next);
  assert.equal(result.outputs["pull-request-url"], pullUrl);
  assert.equal(result.outputs["pull-request-number"], "7");
  assert.equal(result.outputs["pull-request-operation"], "created");
  assert.equal(fixture.pulls.length, 1);
  const pull = fixture.pulls[0];
  assert.ok(pull);
  assert.equal(pull.title, `Patchworks update: ${fixture.next.slice(0, 7)}`);
  assert.ok(pull.body.includes(templateSubject), pull.body);
  const quotedBody = templateBody
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  assert.ok(pull.body.includes(quotedBody), pull.body);
  assert.equal(await fixture.readRef("refs/heads/main"), fixture.baseCommit);
  const head = await fixture.readRef();
  assert.ok(head);
  const show = (...args: string[]) => git(fixture.remote, fixture.env, "show", ...args);
  assert.equal(
    await show("-s", "--format=%P%n%an <%ae>%n%cn <%ce>%n%s", head),
    [
      fixture.baseCommit,
      "fixture-actor <42+fixture-actor@users.noreply.github.com>",
      "Fixture Committer <committer@patchworks.invalid>",
      `Patchworks: sync ${fixture.current.slice(0, 7)} -> ${fixture.next.slice(0, 7)}`,
    ].join("\n"),
  );
  const config: unknown = JSON.parse(await show(`${head}:.patchworks.json`));
  assert.ok(isRecord(config), "Expected a Patchworks config object");
  assert.equal(config["commit"], fixture.next);
  return { pull, head };
}

/**
 * Runs the checked-in composite steps against the packed CLI. The fixture supplies
 * Node and checkout, serves the GitHub API on loopback, and routes the fixture
 * origin's Git transport to a local bare repository.
 */
export async function verifyComposite(
  repositoryRoot: string,
  tarball: string,
  fixtureRoot: string,
): Promise<void> {
  const action = parseAction(await readFile(join(repositoryRoot, "action.yml"), "utf8"));
  const mise = Bun.TOML.parse(await readFile(join(repositoryRoot, "mise.toml"), "utf8"));
  assert.ok(isRecord(mise), "Expected a mise configuration");
  const tools = mise["tools"];
  assert.ok(isRecord(tools) && typeof tools["node"] === "string");
  const setupNode = action.runs.steps.find((step) => step.uses?.startsWith("actions/setup-node@"));
  assert.equal(
    setupNode?.with?.["node-version"],
    tools["node"],
    "Action and mise Node pins differ",
  );
  await mkdir(fixtureRoot, { recursive: true });
  const root = await realpath(fixtureRoot);
  const environment = await createEnvironment(root);

  async function scenario(
    name: string,
    options: Parameters<typeof createFixture>[2],
    verify: (fixture: Fixture, execute: (attempt?: string) => Promise<Result>) => Promise<void>,
  ) {
    const directory = join(root, name);
    await mkdir(directory);
    const fixture = await createFixture(directory, environment, options);
    try {
      await verify(fixture, async (attempt = "initial") => {
        const result = await runComposite(action, resolve(repositoryRoot), resolve(tarball), {
          directory: join(directory, attempt),
          afterUpdateFiles:
            options.change === "late-edit" ? { "sample.txt": "unrelated local edit\n" } : {},
          checkoutFiles: fixture.checkoutFiles,
          populatedGitlink: fixture.populatedGitlink,
          env: fixture.env,
          apiUrl: fixture.apiUrl,
          remote: fixture.remote,
          token: options.token,
        });
        assert.deepEqual(fixture.apiErrors, []);
        return result;
      });
      console.log(`Verified composite Action scenario: ${name}.`);
    } catch (error) {
      throw new Error(`Composite action fixture failed: ${name}`, { cause: error });
    } finally {
      await fixture.close();
    }
  }

  await scenario(
    "up-to-date",
    { change: "none", token: defaultToken },
    async (fixture, execute) => {
      const result = await execute();
      succeeded(result);
      assert.equal(result.outputs["status"], "up-to-date");
      assert.equal(result.outputs["engine-status"], "up-to-date");
      assert.equal(result.outputs["has-changes"], "false");
      assert.equal(result.outputs["next-commit"], fixture.current);
      assert.ok(result.executed.includes("actions/checkout"));
      assert.ok(result.executed.includes("patchworks"));
      assert.deepEqual(fixture.requests, ["pulls:open", "branch"]);
      await checkNoPublication(fixture);
    },
  );

  await scenario("update", { change: "clean", token: defaultToken }, async (fixture, execute) => {
    const result = await execute();
    const { head } = await checkPublication(fixture, result);
    assert.equal(result.outputs["status"], "updates-ready");
    assert.equal(result.outputs["engine-status"], "updated");
    assert.equal(result.outputs["has-rejects"], "false");
    assert.equal(result.outputs["workflow-changes"], "false");
    assert.equal(
      await git(fixture.remote, fixture.env, "show", `${head}:sample.txt`),
      "version two",
    );

    const priorRequests = fixture.requests.length;
    const priorTransport = await fixture.readTransport();
    const rerun = await execute("rerun");
    succeeded(rerun);
    assert.equal(rerun.outputs["status"], "pull-request-open");
    assert.equal(rerun.outputs["pull-request-url"], pullUrl);
    assert.equal(rerun.outputs["has-changes"], "false");
    assert.deepEqual(rerun.executed, ["actions/setup-node", "preflight"]);
    assert.deepEqual(fixture.requests.slice(priorRequests), ["pulls:open"]);
    assert.deepEqual(await fixture.readTransport(), priorTransport);
    assert.equal(fixture.pulls.length, 1);
    assert.equal(await fixture.readRef(), head);
  });

  await scenario(
    "transient-open-pull-read",
    { change: "clean", token: defaultToken, failFirstOpenPullRead: true },
    async (fixture, execute) => {
      await checkPublication(fixture, await execute());
      assert.deepEqual(fixture.requests, [
        "pulls:open",
        "pulls:open",
        "branch",
        "pulls:open",
        "branch",
        "pulls:open",
        "create pull",
      ]);
    },
  );

  await scenario(
    "late-edit",
    { change: "late-edit", token: defaultToken },
    async (fixture, execute) => {
      const result = await execute();
      failed(result, "patchworks", /CLI report/);
      assert.equal(
        await readFile(join(result.workspace, "sample.txt"), "utf8"),
        "unrelated local edit\n",
      );
      assert.equal(await readFile(join(result.workspace, "upstream.txt"), "utf8"), "upstream\n");
      await checkNoPublication(fixture);
    },
  );

  await scenario(
    "unignore-reject",
    { change: "unignore-reject", token: defaultToken },
    async (fixture, execute) => {
      const result = await execute();
      failed(result, "patchworks", /CLI report/);
      assert.equal(await readFile(join(result.workspace, "local.rej"), "utf8"), "local content\n");
      await checkNoPublication(fixture);
    },
  );

  for (const change of [
    "directory-replace",
    "gitlink-file",
    "gitlink-update",
    "gitlink-delete",
    "gitlink-delete-populated",
    "gitlink-replace",
  ] as const) {
    await scenario(change, { change, token: defaultToken }, async (fixture, execute) => {
      const result = await execute();
      const { head } = await checkPublication(fixture, result);
      assert.equal(result.outputs["engine-status"], "updated");
      assert.equal(result.outputs["has-rejects"], "false");
      const templateTree = await git(fixture.template, fixture.env, "ls-tree", "-rz", fixture.next);
      const publishedTree = await git(fixture.remote, fixture.env, "ls-tree", "-rz", head);
      if (fixture.populatedGitlink) {
        const retained = join(result.workspace, fixture.populatedGitlink.path);
        assert.equal(await readFile(join(retained, "dependency.txt"), "utf8"), "version one\n");
        assert.equal(await git(retained, fixture.env, "status", "--porcelain"), "");
      }
      assert.deepEqual(
        publishedTree.split("\0").filter((entry) => !entry.endsWith("\t.patchworks.json")),
        templateTree.split("\0"),
      );
    });
  }

  await scenario(
    "conflict",
    { change: "conflict", token: customToken },
    async (fixture, execute) => {
      const result = await execute();
      const { pull, head } = await checkPublication(fixture, result);
      assert.equal(result.outputs["status"], "conflicts");
      assert.equal(result.outputs["engine-status"], "conflicts");
      assert.equal(result.outputs["has-rejects"], "true");
      assert.equal(result.outputs["had-conflicts"], "true");
      assert.equal(result.outputs["permission-check"], "custom-token");
      const rejectRoot = `.patchworks-rejects/${fixture.next}/`;
      const rejectFiles: unknown = JSON.parse(result.outputs["reject-files-json"] ?? "null");
      assert.ok(isStringArray(rejectFiles) && rejectFiles.length > 0);
      assert.equal(result.outputs["reject-files"], rejectFiles.join("\n"));
      const tree = await git(fixture.remote, fixture.env, "ls-tree", "-r", "--name-only", head);
      assert.deepEqual(
        tree
          .split("\n")
          .filter((path) => path.startsWith(rejectRoot))
          .sort(),
        [...rejectFiles].sort(),
      );
      for (const file of rejectFiles) assert.ok(pull.body.includes(file), pull.body);
      assert.match(result.summary, /Status: \*\*conflicts\*\*/);
      assert.equal(
        await git(fixture.remote, fixture.env, "show", `${head}:sample.txt`),
        "consumer's own version",
      );
    },
  );

  for (const change of ["workflow", "workflow-rename"] as const) {
    const name = change === "workflow" ? "workflow-permission" : change;
    await scenario(name, { change, token: defaultToken }, async (fixture, execute) => {
      const result = await execute();
      failed(result, "Check workflow update permissions", /GITHUB_TOKEN cannot push/);
      assert.equal(result.outputs["workflow-changes"], "true");
      assert.equal(result.outputs["workflow-files"], workflowFile);
      assert.equal(result.outputs["workflow-files-json"], JSON.stringify([workflowFile]));
      assert.deepEqual(fixture.requests, ["pulls:open", "branch"]);
      const destination = change === "workflow" ? workflowFile : "retired.txt";
      assert.equal(
        await readFile(join(result.workspace, destination), "utf8"),
        "name: Fixture workflow\non: [push]\n",
      );
      await checkNoPublication(fixture);
    });
  }

  await scenario(
    "interrupted-creation",
    {
      change: "clean",
      token: defaultToken,
      pullCreationFailure: "before-create",
    },
    async (fixture, execute) => {
      failed(await execute(), "pull_request", /503|Fixture PR creation unavailable/);
      assert.equal(fixture.pulls.length, 1);
      const head = await fixture.readRef();
      assert.ok(
        head && head !== fixture.baseCommit,
        "PR creation failure must preserve the pushed commit",
      );
      assert.equal(
        await git(fixture.remote, fixture.env, "show", `${head}:sample.txt`),
        "version two",
      );

      const priorRequests = fixture.requests.length;
      const priorTransport = await fixture.readTransport();
      const rerun = await execute("rerun");
      failed(rerun, "preflight", /exists without an open pull request/);
      assert.deepEqual(rerun.executed, ["actions/setup-node", "preflight"]);
      assert.deepEqual(fixture.requests.slice(priorRequests), [
        "pulls:open",
        "branch",
        "pulls:closed",
      ]);
      assert.deepEqual(await fixture.readTransport(), priorTransport);
      assert.equal(fixture.pulls.length, 1);
      assert.equal(await fixture.readRef(), head);
    },
  );

  await scenario(
    "lost-creation-acknowledgement",
    { change: "clean", token: defaultToken, pullCreationFailure: "after-create" },
    async (fixture, execute) => {
      await checkPublication(fixture, await execute());
      assert.equal(fixture.requests.filter((request) => request === "create pull").length, 1);
      assert.deepEqual(fixture.requests.slice(-2), ["create pull", "pulls:open:base"]);
    },
  );

  for (const race of ["absent", "existing"] as const) {
    await scenario(
      `concurrent-${race}`,
      { change: "clean", token: defaultToken, race },
      async (fixture, execute) => {
        const result = await execute();
        assert.equal(result.failure?.step, "pull_request", result.failure?.stderr);
        const transport = await fixture.readTransport();
        const competitor = transport.find(({ command }) => command === "competing push");
        const push = transport.find(({ command }) => command === "push");
        assert.equal(competitor?.code, 0, result.failure?.stderr);
        assert.ok(push?.command === "push" && push.code !== 0, JSON.stringify(transport));
        assert.match(push.stderr, /stale info/);
        assert.ok(
          push.args.includes(`--force-with-lease=${branchRef}:${fixture.mergedHead ?? ""}`),
        );
        assert.equal(await fixture.readRef(), fixture.competingCommit);
        assert.equal(fixture.pulls.length, 0);
      },
    );
  }
}
