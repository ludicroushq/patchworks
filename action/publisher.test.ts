import type {
  SpawnSyncOptions,
  SpawnSyncOptionsWithBufferEncoding,
  SpawnSyncOptionsWithStringEncoding,
  SpawnSyncReturns,
} from "node:child_process";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { changedPathsDigest, collectReport } from "./runtime.mjs";
import { publishUpdate } from "./publisher.mjs";

const origin = "https://github.test/owner/repo.git";
const repository = "owner/repo";
const branch = "patchworks/update";
const base = "release/stable";
const branchRef = `refs/heads/${branch}`;
const baseRef = `refs/heads/${base}`;
const token = "fixture-github-token";
const pullUrl = "https://github.test/owner/repo/pull/7";
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function repo(directory: string, initialBranch = base) {
  git(directory, "init", "--initial-branch", initialBranch);
  git(directory, "config", "user.name", "Fixture");
  git(directory, "config", "user.email", "fixture@example.test");
  git(directory, "config", "commit.gpgsign", "false");
}

function urlOf(input: Parameters<typeof fetch>[0]) {
  if (input instanceof URL) return input;
  return new URL(typeof input === "string" ? input : input.url);
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "patchworks-publish-test-"));
  directories.push(directory);
  const workspace = mkdtempSync(join(directory, "checkout-"));
  const remote = mkdtempSync(join(directory, "remote-"));
  repo(workspace);
  git(remote, "init", "--bare");
  writeFileSync(join(workspace, "tracked.txt"), "base\n");
  writeFileSync(join(workspace, ".gitignore"), "*.rej\n");
  git(workspace, "add", "-A");
  git(workspace, "commit", "-m", "Base");
  git(workspace, "push", remote, `HEAD:${baseRef}`);
  git(workspace, "remote", "add", "origin", origin);
  const baseSha = git(workspace, "rev-parse", "HEAD");
  writeFileSync(join(workspace, "tracked.txt"), "update\n");
  const transport: { args: readonly string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
  const beforePush = vi.fn<() => void>();
  const afterPush = vi.fn<() => void>();
  function spawn(
    program: string,
    options: SpawnSyncOptionsWithStringEncoding,
  ): SpawnSyncReturns<string>;
  function spawn(
    program: string,
    args: readonly string[],
    options: SpawnSyncOptionsWithStringEncoding,
  ): SpawnSyncReturns<string>;
  function spawn(
    program: string,
    argsOrOptions?: readonly string[] | SpawnSyncOptionsWithBufferEncoding,
    options?: SpawnSyncOptionsWithBufferEncoding,
  ): SpawnSyncReturns<Buffer<ArrayBuffer>>;
  function spawn(
    program: string,
    argsOrOptions?: readonly string[] | SpawnSyncOptions,
    options?: SpawnSyncOptions,
  ): SpawnSyncReturns<string | Buffer<ArrayBuffer>>;
  function spawn(
    program: string,
    argsOrOptions?: readonly string[] | SpawnSyncOptions,
    options?: SpawnSyncOptions,
  ) {
    if (!argsOrOptions || !("length" in argsOrOptions)) {
      return spawnSync(program, argsOrOptions ?? options);
    }
    const args = argsOrOptions;
    if (!args.includes(origin)) return spawnSync(program, args, options);
    transport.push({ args, env: options?.env });
    const isPush = args[0] === "push";
    if (isPush) beforePush();
    const result = spawnSync(
      program,
      args.map((arg) => (arg === origin ? remote : arg)),
      options,
    );
    if (isPush && result.status === 0) afterPush();
    return result;
  }

  function pull() {
    return {
      state: "open",
      head: {
        ref: branch,
        sha: git(remote, "rev-parse", branchRef),
        repo: { full_name: repository },
      },
      base: { ref: base, repo: { full_name: repository } },
      html_url: pullUrl,
      number: 7,
    };
  }

  const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
    return init?.method === "POST" ? Response.json(pull(), { status: 201 }) : Response.json([]);
  });

  const options = {
    apiUrl: "https://api.github.test",
    author: "Template Author <author@example.test>",
    base,
    body: "Update summary\n\n## Rejects\n\n- `ignored.rej`",
    branch,
    commitMessage: "Update template\n\nDetails.",
    committer: "Actions Committer <committer@example.test>",
    expectedBranch: "absent",
    fetchImpl,
    rejectFiles: [],
    repository,
    serverUrl: "https://github.test",
    spawn,
    title: "Update template",
    token,
    workspace,
  };
  const pushRef = (ref: string) => {
    git(workspace, "push", remote, `HEAD:${ref}`);
  };

  return {
    afterPush,
    baseSha,
    beforePush,
    fetchImpl,
    options,
    pull,
    pushRef,
    remote,
    transport,
    workspace,
  };
}

describe("Patchworks publisher", () => {
  it("refuses later edits to tracked paths outside the collected change set", async () => {
    const { fetchImpl, options, transport, workspace } = fixture();
    const expectedPathsDigest = changedPathsDigest(["tracked.txt"]);
    writeFileSync(join(workspace, ".gitignore"), "new-rule\n");
    await expect(publishUpdate({ ...options, expectedPathsDigest })).rejects.toThrow(
      /paths changed/,
    );
    expect(transport).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(git(workspace, "diff", "--cached", "--name-only")).toBe("");
  });

  it.each(["build-cache.dat", "local.rej"])(
    "stops before transport when an ignore rule change exposes %s",
    async (file) => {
      const { fetchImpl, options, pushRef, transport, workspace } = fixture();
      writeFileSync(join(workspace, ".gitignore"), `${file}\n`);
      git(workspace, "commit", "-am", "Ignore local file");
      pushRef(baseRef);
      writeFileSync(join(workspace, file), "local content\n");
      expect(git(workspace, "status", "--porcelain")).toBe("");
      writeFileSync(join(workspace, ".gitignore"), "other.dat\n");
      const status = git(workspace, "status", "--porcelain");
      const rejectFiles = file.endsWith(".rej") ? [file] : [];

      await expect(publishUpdate({ ...options, rejectFiles })).rejects.toThrow(/untracked file/);

      expect(transport).toEqual([]);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(git(workspace, "status", "--porcelain")).toBe(status);
      expect(readFileSync(join(workspace, file), "utf8")).toBe("local content\n");
    },
  );

  it.each(["missing", "ignored"])(
    "stops before transport for a reported %s reject that was not prepared",
    async (state) => {
      const { fetchImpl, options, transport, workspace } = fixture();
      if (state === "ignored") writeFileSync(join(workspace, "orphan.rej"), "local content\n");
      await expect(publishUpdate({ ...options, rejectFiles: ["orphan.rej"] })).rejects.toThrow(
        /reject artifact/,
      );
      expect(transport).toEqual([]);
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("publishes only the replacement leaves of deleted tracked directories", async () => {
    const { options, pushRef, remote, workspace } = fixture();
    const paths = ["item[1]\n", "link"];
    for (const path of paths) {
      mkdirSync(join(workspace, path, "nested"), { recursive: true });
      writeFileSync(join(workspace, path, "nested", "tracked"), "old\n");
    }
    git(workspace, "add", "-A");
    git(workspace, "commit", "-m", "Add tracked directories");
    pushRef(baseRef);
    for (const path of paths) rmSync(join(workspace, path), { recursive: true });
    writeFileSync(join(workspace, "item[1]\n"), "new\n");
    symlinkSync("tracked.txt", join(workspace, "link"));
    const status = git(workspace, "status", "--porcelain");

    await publishUpdate(options);

    expect(git(remote, "show", `${branchRef}:item[1]\n`)).toBe("new");
    expect(git(remote, "show", `${branchRef}:link`)).toBe("tracked.txt");
    expect(git(remote, "ls-tree", branchRef, "link")).toMatch(/^120000 blob/);
    expect(git(workspace, "status", "--porcelain")).toBe(status);
  });

  it("preserves a staged gitlink deletion even when the submodule checkout remains", async () => {
    const { options, pushRef, remote, workspace } = fixture();
    const submodule = mkdtempSync(join(workspace, "removed-"));
    repo(submodule);
    writeFileSync(join(submodule, "dependency.txt"), "dependency content\n");
    git(submodule, "add", "dependency.txt");
    git(submodule, "commit", "-m", "Dependency");
    const gitlink = submodule.slice(workspace.length + 1);
    git(workspace, "add", "--", gitlink);
    git(workspace, "commit", "-m", "Add gitlink");
    pushRef(baseRef);
    git(workspace, "update-index", "--force-remove", "--", gitlink);

    // Older CLIs include both the deletion and the untracked nested checkout.
    const reportPath = join(remote, "report.json");
    writeFileSync(
      reportPath,
      JSON.stringify({
        changedFiles: [gitlink, `${gitlink}/`, "tracked.txt"],
        commitMessage: "Remove dependency",
        prTitle: "Remove dependency",
      }),
    );
    const { changedFiles, outputs } = collectReport({ workspace, reportPath });
    expect(changedFiles).toEqual([gitlink, "tracked.txt"]);
    await expect(
      publishUpdate({
        ...options,
        expectedPathsDigest: outputs.changed_paths_digest,
      }),
    ).resolves.toMatchObject({
      "pull-request-operation": "created",
    });

    expect(git(remote, "ls-tree", branchRef, "--", gitlink)).toBe("");
    expect(git(submodule, "show", "HEAD:dependency.txt")).toBe("dependency content");
    git(workspace, "clone", "--no-local", submodule, "unrelated");
    expect(() => collectReport({ workspace, reportPath })).toThrow(/checkout paths do not match/);
  });

  it("refuses an untracked file beside a prepared gitlink replacement", async () => {
    const { baseSha, fetchImpl, options, pushRef, transport, workspace } = fixture();
    git(workspace, "update-index", "--add", "--cacheinfo", `160000,${baseSha},item`);
    git(workspace, "commit", "-m", "Add gitlink");
    pushRef(baseRef);
    git(workspace, "update-index", "--force-remove", "--", "item");
    mkdirSync(join(workspace, "item"));
    writeFileSync(join(workspace, "item", "child"), "prepared\n");
    git(workspace, "add", "--intent-to-add", "--", "item/child");
    writeFileSync(join(workspace, "item", "other"), "local\n");

    await expect(publishUpdate(options)).rejects.toThrow(/untracked file .*item\/other/);
    expect(transport).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("publishes the prepared tree, retaining staged gitlinks and including ignored reject artifacts", async () => {
    const { baseSha, fetchImpl, options, remote, transport, workspace } = fixture();
    const submodule = mkdtempSync(join(workspace, "submodule-"));
    repo(submodule);
    git(submodule, "commit", "--allow-empty", "-m", "Old");
    const oldPointer = git(submodule, "rev-parse", "HEAD");
    git(submodule, "commit", "--allow-empty", "-m", "New");
    const newPointer = git(submodule, "rev-parse", "HEAD");
    git(submodule, "checkout", "--detach", oldPointer);
    const gitlink = submodule.slice(workspace.length + 1);
    git(workspace, "update-index", "--add", "--cacheinfo", `160000,${newPointer},${gitlink}`);
    writeFileSync(join(workspace, "new\nfile.txt"), "new content\n");
    writeFileSync(join(workspace, "ignored.rej"), "reject content\n");
    git(workspace, "add", "--intent-to-add", "--force", "--", "new\nfile.txt", "ignored.rej");
    const status = git(workspace, "status", "--porcelain");

    await expect(publishUpdate({ ...options, rejectFiles: ["ignored.rej"] })).resolves.toEqual({
      "pull-request-number": 7,
      "pull-request-operation": "created",
      "pull-request-url": pullUrl,
    });

    expect(git(workspace, "status", "--porcelain")).toBe(status);
    expect(git(workspace, "rev-parse", "HEAD")).toBe(baseSha);
    expect(git(remote, "rev-parse", `${branchRef}^`)).toBe(baseSha);
    expect(git(remote, "rev-parse", `${branchRef}:${gitlink}`)).toBe(newPointer);
    expect(git(remote, "show", `${branchRef}:new\nfile.txt`)).toBe("new content");
    expect(git(remote, "show", `${branchRef}:ignored.rej`)).toBe("reject content");
    expect(git(remote, "show", `${branchRef}:tracked.txt`)).toBe("update");
    expect(git(remote, "log", "-1", "--format=%an <%ae>%n%cn <%ce>%n%B", branchRef)).toBe(
      `Template Author <author@example.test>\nActions Committer <committer@example.test>\n${options.commitMessage}`,
    );
    expect(transport[1]?.args).toEqual([
      "push",
      "--no-follow-tags",
      `--force-with-lease=${branchRef}:`,
      origin,
      `${git(remote, "rev-parse", branchRef)}:${branchRef}`,
    ]);
    expect(transport[1]?.env).toMatchObject({
      GIT_CONFIG_KEY_0: `http.${origin}.extraheader`,
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
      GIT_CONFIG_KEY_1: "http.followRedirects",
      GIT_CONFIG_VALUE_1: "false",
    });
    const post = fetchImpl.mock.calls[1];
    expect(post && urlOf(post[0]).href).toBe("https://api.github.test/repos/owner/repo/pulls");
    expect(post?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ head: branch, base, title: options.title, body: options.body }),
    });
  });

  it("replaces a retained update branch using the exact preflight SHA", async () => {
    const { baseSha, options, pushRef, transport, workspace } = fixture();
    git(workspace, "commit", "--allow-empty", "-m", "Retained update");
    const retainedSha = git(workspace, "rev-parse", "HEAD");
    pushRef(branchRef);
    git(workspace, "reset", "--mixed", baseSha);

    await publishUpdate({ ...options, expectedBranch: retainedSha });

    expect(transport[1]?.args).toContain(`--force-with-lease=${branchRef}:${retainedSha}`);
  });

  it.each(["created", "advanced", "deleted"] as const)(
    "preserves a branch %s between the last open-PR read and the push",
    async (change) => {
      const { baseSha, beforePush, fetchImpl, options, pushRef, remote, workspace } = fixture();
      if (change !== "created") pushRef(branchRef);
      const expectedBranch = change === "created" ? "absent" : baseSha;
      beforePush.mockImplementation(() => {
        if (change === "deleted") git(remote, "update-ref", "-d", branchRef);
        else if (change === "created") pushRef(branchRef);
        else {
          git(workspace, "commit", "-am", "Concurrent update");
          pushRef(branchRef);
        }
      });

      await expect(publishUpdate({ ...options, expectedBranch })).rejects.toThrow("stale info");
      const remaining = git(remote, "for-each-ref", "--format=%(objectname)", branchRef);
      expect(remaining).toBe(change === "deleted" ? "" : git(workspace, "rev-parse", "HEAD"));
      expect(fetchImpl).toHaveBeenCalledOnce();
    },
  );

  it("stops before the push when the base ref changed after checkout", async () => {
    const { fetchImpl, options, remote, transport } = fixture();
    git(remote, "update-ref", "-d", baseRef);

    await expect(publishUpdate(options)).rejects.toThrow("changed since checkout");

    expect(transport.map(({ args }) => args[0])).toEqual(["ls-remote"]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("leaves the newly pushed branch for review if the base changes during publication", async () => {
    const { afterPush, fetchImpl, options, remote } = fixture();
    afterPush.mockImplementation(() => {
      git(remote, "update-ref", "-d", baseRef);
    });

    await expect(publishUpdate(options)).rejects.toThrow(
      /Pushed [0-9a-f]{40}.*remote base or update branch changed/,
    );

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(git(remote, "rev-parse", branchRef)).toMatch(/^[0-9a-f]{40}$/);
  });

  it("does not push if an open PR appears after the separate composite guard", async () => {
    const { fetchImpl, options, transport } = fixture();
    fetchImpl.mockResolvedValueOnce(Response.json([{ html_url: pullUrl }]));

    await expect(publishUpdate(options)).rejects.toThrow("open Patchworks pull request appeared");

    expect(transport.map(({ args }) => args[0])).toEqual(["ls-remote"]);
  });

  it("refuses a checkout from a different repository before any authenticated Git command", async () => {
    const { fetchImpl, options, transport, workspace } = fixture();
    git(workspace, "remote", "set-url", "origin", "https://github.test/owner/other.git");

    await expect(publishUpdate(options)).rejects.toThrow(
      "HTTPS URL of the current GitHub repository",
    );

    expect(transport).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns the existing PR when only the creation acknowledgement was lost", async () => {
    const { fetchImpl, options, pull } = fixture();
    fetchImpl.mockImplementation(async (input, init) => {
      if (init?.method === "POST") throw new TypeError("connection closed");
      const url = urlOf(input);
      if (!url.searchParams.has("base")) return Response.json([]);
      expect(url.searchParams.get("base")).toBe(base);
      expect(url.searchParams.get("head")).toBe(`owner:${branch}`);
      return Response.json([pull()]);
    });

    await expect(publishUpdate(options)).resolves.toMatchObject({ "pull-request-url": pullUrl });

    expect(fetchImpl.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual([
      "GET",
      "POST",
      "GET",
    ]);
  });

  it("leaves the branch and reports recovery steps when the follow-up PR points to another commit", async () => {
    const { baseSha, fetchImpl, options, pull, remote } = fixture();
    fetchImpl.mockImplementation(async (input, init) => {
      if (init?.method === "POST") {
        return Response.json({ message: "Unavailable" }, { status: 503 });
      }
      if (!urlOf(input).searchParams.has("base")) return Response.json([]);
      const different = pull();
      different.head.sha = baseSha;
      return Response.json([different]);
    });

    const result = publishUpdate(options);
    await expect(result).rejects.toThrow(
      "review the branch before opening a pull request manually",
    );
    const pushed = git(remote, "rev-parse", branchRef);
    await expect(result).rejects.toThrow(`Pushed ${pushed} to ${branch}`);
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual([
      "GET",
      "POST",
      "GET",
    ]);
  });

  it("does not publish or use GitHub credentials for an unchanged prepared tree", async () => {
    const { fetchImpl, options, transport, workspace } = fixture();
    git(workspace, "restore", "tracked.txt");

    await expect(publishUpdate(options)).resolves.toEqual({ "pull-request-operation": "none" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(transport).toEqual([]);
  });
});
