import { spawnSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createUpdatePull,
  ensureNoOpenPull,
  isCommitSha,
  isRejectArtifact,
  verifyPublishSnapshot,
} from "./runtime.mjs";

/**
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 * @param {typeof spawnSync} spawn
 * @param {string[]} args
 * @param {string} [input]
 */
function git(cwd, env, spawn, args, input) {
  const result = spawn("git", args, {
    cwd,
    env,
    encoding: "utf8",
    input,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 90_000,
  });
  if (!result.error && result.status === 0) return result.stdout.replace(/\r?\n$/, "");
  const detail = result.error?.message || result.stderr.trim() || result.stdout.trim();
  throw new Error(`git ${args[0]} failed${detail ? `: ${detail}` : ""}`);
}

/** @param {string} value @param {string} role */
function identity(value, role) {
  const match = /^([^<>\r\n]+) <([^<>\s]+)>$/.exec(value);
  const name = match?.[1]?.trim();
  const email = match?.[2];
  if (!name || !email || value.includes("\0")) {
    throw new Error(`Patchworks ${role} must be in 'Name <email>' format`);
  }
  return { name, email };
}

/** @param {string} serverUrl @param {string} repository @param {string} origin */
function checkoutUrl(serverUrl, repository, origin) {
  const server = new URL(serverUrl);
  const url = new URL(origin);
  if (
    server.protocol !== "https:" ||
    server.username ||
    server.password ||
    url.origin !== server.origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^[\w.-]+\/[\w.-]+$/.test(repository) ||
    ![`/${repository.toLowerCase()}`, `/${repository.toLowerCase()}.git`].includes(
      url.pathname.toLowerCase(),
    ) ||
    origin !== url.href
  ) {
    throw new Error("Checkout origin must be the HTTPS URL of the current GitHub repository");
  }
  return url.href;
}

/** @param {string} rawDiff */
function stagedGitlinks(rawDiff) {
  const records = rawDiff.split("\0");
  const gitlinks = [];
  const removed = [];
  const directories = new Set();
  for (let index = 0; index < records.length - 1; index += 2) {
    const [oldMode, newMode] = records[index]?.slice(1).split(" ") ?? [];
    const path = records[index + 1];
    if (!path || !newMode) continue;

    if (newMode === "160000") gitlinks.push(path);
    if (newMode === "000000") {
      if (oldMode === "160000") removed.push(path);
      continue;
    }

    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      const directory = path.slice(0, slash);
      if (directories.has(directory)) break;
      directories.add(directory);
    }
  }

  // Do not resurrect a deleted submodule checkout. A replaced gitlink can
  // have intent-to-add children, which must be included in the published tree.
  return [...gitlinks, ...removed.filter((path) => !directories.has(path))].map(
    (path) => `:(exclude,literal)${path}`,
  );
}

/** @param {string[]} paths @param {string} workspace */
function rejectPathspecs(paths, workspace) {
  return paths
    .filter((path) => {
      if (
        !isRejectArtifact(path) ||
        path.includes("\0") ||
        path.split(/[\\/]/).some((segment) => !segment || segment === "." || segment === "..")
      ) {
        throw new Error("Patchworks reported an invalid reject artifact path");
      }
      return lstatSync(join(workspace, path), { throwIfNoEntry: false })?.isFile();
    })
    .map((path) => `:(literal)${path}`);
}

/** @param {string} output @param {string} ref */
function remoteSha(output, ref) {
  const line = output.split(/\r?\n/).find((entry) => entry.endsWith(`\t${ref}`));
  const sha = line?.split("\t")[0];
  return isCommitSha(sha) ? sha.toLowerCase() : "absent";
}

/** @param {unknown} error @param {string[]} secrets */
function errorDetail(error, secrets) {
  const message = error instanceof Error ? error.message : String(error);
  return secrets.reduce((redacted, secret) => redacted.replaceAll(secret, "[redacted]"), message);
}

/**
 * @param {import("./runtime.mjs").PublishContext & {
 *   author: string, base: string, body: string, commitMessage: string, committer: string,
 *   expectedBranch: string, rejectFiles: string[], serverUrl: string, spawn?: typeof spawnSync,
 *   title: string, workspace: string,
 * }} options
 */
export async function publishUpdate(options) {
  const {
    author,
    base,
    branch,
    commitMessage,
    committer,
    expectedBranch,
    rejectFiles,
    repository,
    serverUrl,
    spawn = spawnSync,
    title,
    token,
    workspace,
  } = options;
  verifyPublishSnapshot(token, expectedBranch);
  if (!base || !branch || base === branch || !title.trim() || !commitMessage.trim()) {
    throw new Error(
      "Publishing requires distinct base and update branches, a commit message, and a pull-request title",
    );
  }
  const authorIdentity = identity(author, "author");
  const committerIdentity = identity(committer, "committer");
  const env = { ...process.env };
  delete env["GITHUB_TOKEN"];
  delete env["PATCHWORKS_TOKEN"];
  /** @param {string[]} args */
  const local = (args) => git(workspace, env, spawn, args);
  const baseRef = `refs/heads/${base}`;
  const branchRef = `refs/heads/${branch}`;
  local(["check-ref-format", baseRef]);
  local(["check-ref-format", branchRef]);

  const rawOrigin = local(["config", "--get-all", "remote.origin.url"]);
  if (
    rawOrigin.includes("\n") ||
    local(["remote", "get-url", "--all", "origin"]) !== rawOrigin ||
    local(["remote", "get-url", "--push", "--all", "origin"]) !== rawOrigin
  ) {
    throw new Error("Checkout origin must use a single HTTPS URL for fetch and push");
  }
  const url = checkoutUrl(serverUrl, repository, rawOrigin);
  const baseSha = local(["rev-parse", "--verify", "HEAD^{commit}"]);
  const baseTree = local(["rev-parse", "--verify", "HEAD^{tree}"]);
  const objectDirectory = local(["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  const index = local(["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  const objectFormat = local(["rev-parse", "--show-object-format"]);

  const directory = mkdtempSync(join(tmpdir(), "patchworks-publish-"));
  const authentication = Buffer.from(`x-access-token:${token}`).toString("base64");
  const secrets = [token, authentication];
  try {
    // Stage from the prepared index in order to retain the CLI's gitlink changes.
    const publishIndex = join(directory, "index");
    copyFileSync(index, publishIndex);
    const stagingEnv = { ...env, GIT_INDEX_FILE: publishIndex };
    /** @param {string[]} args @param {string} [input] */
    const stage = (args, input) => git(workspace, stagingEnv, spawn, args, input);
    const gitlinks = stagedGitlinks(
      stage([
        "diff",
        "--cached",
        "--raw",
        "--no-renames",
        "--ignore-submodules=none",
        "--ita-visible-in-index",
        "-z",
        baseSha,
      ]),
    );
    stage(
      ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
      [".", ...gitlinks, ""].join("\0"),
    );
    const rejects = rejectPathspecs(rejectFiles, workspace);
    if (rejects.length > 0) {
      stage(
        ["add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"],
        [...rejects, ""].join("\0"),
      );
    }
    const tree = stage(["write-tree"]);
    if (tree === baseTree) return { "pull-request-operation": "none" };
    const sha = git(
      workspace,
      {
        ...env,
        GIT_AUTHOR_NAME: authorIdentity.name,
        GIT_AUTHOR_EMAIL: authorIdentity.email,
        GIT_COMMITTER_NAME: committerIdentity.name,
        GIT_COMMITTER_EMAIL: committerIdentity.email,
      },
      spawn,
      ["commit-tree", tree, "-p", baseSha, "-F", "-"],
      commitMessage,
    );

    // Isolate transport from checkout configuration and inherited Git credential settings.
    const transportEnv = {
      ...Object.fromEntries(
        Object.entries(env).filter(
          ([key]) =>
            !key.startsWith("GIT_") || key === "GIT_SSL_CAINFO" || key === "GIT_SSL_CAPATH",
        ),
      ),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(directory, "empty-gitconfig"),
    };
    git(directory, transportEnv, spawn, [
      "init",
      "--bare",
      "--quiet",
      "--template=",
      `--object-format=${objectFormat}`,
    ]);
    Object.assign(transportEnv, {
      GIT_OBJECT_DIRECTORY: objectDirectory,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: `http.${url}.extraheader`,
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${authentication}`,
      GIT_CONFIG_KEY_1: "http.followRedirects",
      GIT_CONFIG_VALUE_1: "false",
    });
    /** @param {string[]} args */
    const transport = (args) => git(directory, transportEnv, spawn, args);

    const before = transport(["ls-remote", "--refs", url, baseRef]);
    if (remoteSha(before, baseRef) !== baseSha) {
      throw new Error(
        `Base branch ${JSON.stringify(base)} changed since checkout. Rerun the update from the new base.`,
      );
    }
    await ensureNoOpenPull(options);
    const expected = expectedBranch === "absent" ? "" : expectedBranch;
    try {
      transport([
        "push",
        "--no-follow-tags",
        `--force-with-lease=${branchRef}:${expected}`,
        url,
        `${sha}:${branchRef}`,
      ]);
    } catch (error) {
      throw new Error(
        `Push of ${sha} to ${branch} could not be confirmed. Inspect the remote branch before rerunning. ${errorDetail(error, secrets)}`,
      );
    }

    try {
      const after = transport(["ls-remote", "--refs", url, baseRef, branchRef]);
      if (remoteSha(after, baseRef) !== baseSha || remoteSha(after, branchRef) !== sha) {
        throw new Error("The remote base or update branch changed around the push");
      }
      return await createUpdatePull({ ...options, sha });
    } catch (error) {
      throw new Error(
        `Pushed ${sha} to ${branch}, but pull-request creation could not be confirmed. ` +
          `Check for an existing pull request from ${branch} to ${base}. If one is absent and the branch still points to ${sha}, review the branch before opening a pull request manually. ` +
          errorDetail(error, secrets),
      );
    }
  } catch (error) {
    // The errors from Git or GitHub can contain credentials. Expose only the redacted message.
    throw new Error(errorDetail(error, secrets));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
