import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, lstatSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const WORKFLOW_PREFIX = ".github/workflows/";
const NPM_REGISTRY = "https://registry.npmjs.org/";
const MAX_CONFIG_BYTES = 1024 * 1024;
const HISTORY_PAGE_SIZE = 100;
const MAX_HISTORY_PAGES = 10;
const API_TIMEOUT_MS = 10_000;

/**
 * @typedef {object} PublishContext
 * @property {string} apiUrl
 * @property {string} branch
 * @property {typeof fetch} [fetchImpl]
 * @property {string} repository
 * @property {string} token
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is unknown[]} */
function isArray(value) {
  return Array.isArray(value);
}

/** @param {string} body */
function cleanApiErrorBody(body) {
  try {
    /** @type {unknown} */
    const parsed = JSON.parse(body);
    const message = isObject(parsed) ? parsed["message"] : undefined;
    return typeof message === "string" ? message : "unknown error";
  } catch {
    return "unknown error";
  }
}

/** @param {unknown} value */
function escapeAnnotation(value) {
  return String(value)
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A")
    .replaceAll(":", "%3A")
    .replaceAll(",", "%2C");
}

/** @param {string} file */
function displayPath(file) {
  return JSON.stringify(file).slice(1, -1).replaceAll("`", "\\`");
}

/** @param {string} repository */
function normalizeRepository(repository) {
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(repository);
  const [, owner, name] = match ?? [];
  if (!owner || !name) {
    throw new Error(`Invalid GitHub repository identifier: ${repository}`);
  }
  return { owner, name };
}

/** @param {string} apiUrl @param {string} relativePath */
function apiEndpoint(apiUrl, relativePath) {
  const base = new URL(apiUrl);
  base.pathname = `${base.pathname.replace(/\/+$/, "")}/`;
  base.search = "";
  base.hash = "";
  return new URL(relativePath.replace(/^\/+/, ""), base);
}

/** @param {string} value */
function encodePath(value) {
  return value.split("/").map(encodeURIComponent).join("/");
}

/** @param {boolean} customToken */
function permissionCheck(customToken) {
  return customToken ? "custom-token" : "not-verifiable";
}

/** @param {string} message @param {boolean} customToken */
function blockedPreflight(message, customToken) {
  return {
    blocked: true,
    message,
    outputs: {
      permission_check: permissionCheck(customToken),
      pull_request_url: "",
      skip: "false",
      status: "blocked",
    },
  };
}

function defaultTokenWarning() {
  return (
    "Patchworks is using GITHUB_TOKEN. GitHub does not grant this token the Administration permission needed to verify whether Actions may create pull requests. " +
    "Before relying on automation, enable Settings > Actions > General > Workflow permissions > Allow GitHub Actions to create and approve pull requests. " +
    "Pull requests created with GITHUB_TOKEN do not trigger normal unattended CI; use a GitHub App installation token or personal access token when checks must start automatically."
  );
}

/** @param {unknown} value @returns {value is string} */
export function isCommitSha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(value);
}

/** @param {unknown[]} pulls */
function newestMergedPullRequest(pulls) {
  /** @type {Set<string>} */
  const newestHeads = new Set();
  let newestTime = Number.NEGATIVE_INFINITY;

  for (const pull of pulls) {
    const { merged_at: mergedAt, head } = isObject(pull) ? pull : {};
    if (mergedAt === null) continue;
    const mergedTime = typeof mergedAt === "string" ? Date.parse(mergedAt) : Number.NaN;
    const headSha = isObject(head) ? head["sha"] : null;
    if (!Number.isFinite(mergedTime) || !isCommitSha(headSha)) {
      throw new Error("GitHub returned invalid pull-request history");
    }
    if (mergedTime > newestTime) {
      newestHeads.clear();
      newestTime = mergedTime;
    }
    if (mergedTime === newestTime) newestHeads.add(headSha.toLowerCase());
  }

  if (newestHeads.size > 1) {
    throw new Error("Multiple pull requests share the latest merge time with different heads");
  }
  return newestHeads.values().next().value ?? null;
}

/** @param {unknown} value @returns {string[]} */
function safeJsonArray(value) {
  if (!isArray(value)) return [];
  return value.filter((entry) => typeof entry === "string");
}

/** @param {Record<string, unknown>} report @param {string} camelCase @param {string} snakeCase */
function reportValue(report, camelCase, snakeCase) {
  return report[camelCase] ?? report[snakeCase];
}

/** @param {unknown} value */
function commitOutput(value) {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : "";
}

/** @param {string} file */
export function isRejectArtifact(file) {
  return (
    file.endsWith(".rej") || (file.startsWith(".patchworks-rejects/") && file.endsWith(".patch"))
  );
}

/** @param {string} output */
function parseGitStatus(output) {
  const records = output.split("\0");
  const files = [];

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record) continue;
    if (record.length < 4 || record[2] !== " ") {
      throw new Error("Unable to parse git status output safely");
    }

    const status = record.slice(0, 2);
    files.push(record.slice(3));

    if (status.includes("R") || status.includes("C")) {
      const source = records[index + 1];
      if (!source) {
        throw new Error("Git reported a rename or copy without a source path");
      }
      files.push(source);
      index += 1;
    }
  }

  return [...new Set(files)].sort();
}

/** @param {string} body @param {string[]} rejectFiles @param {boolean} hadConflicts @param {string} guidance */
function replaceRejectSection(body, rejectFiles, hadConflicts, guidance) {
  const noRejects = hadConflicts
    ? "- Conflicts reported; no reject artifact paths were available."
    : "- None";
  const rejects =
    rejectFiles.length === 0
      ? noRejects
      : rejectFiles.map((file) => `- \`${displayPath(file)}\``).join("\n");
  const section = [`## Rejects\n\n${rejects}`, guidance].filter(Boolean).join("\n\n");
  const existing = /(^|\n)## Rejects\s*\n[\s\S]*?(?=\n## |$)/;

  if (existing.test(body)) {
    return body.replace(existing, (_match, prefix) => `${prefix}${section}`);
  }

  return `${body.trim()}${body.trim() ? "\n\n" : ""}${section}`;
}

/** @param {URL} url @param {string} token @param {typeof fetch} fetchImpl @param {Record<string, string>} [post] */
async function requestJson(url, token, fetchImpl, post) {
  const response = await fetchImpl(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(post ? { "Content-Type": "application/json" } : {}),
    },
    ...(post ? { method: "POST", body: JSON.stringify(post) } : {}),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    const error = new Error(
      `GitHub API request failed (${response.status}): ${cleanApiErrorBody(body)}`,
    );
    const retryable =
      [408, 500, 502, 503, 504].includes(response.status) &&
      !response.headers.has("retry-after") &&
      response.headers.get("x-ratelimit-remaining") !== "0";
    throw Object.assign(error, { status: response.status, retryable });
  }

  const body = await response.text();
  return {
    data: /** @type {unknown} */ (body ? JSON.parse(body) : null),
    hasNextPage: /;\s*rel="next"/.test(response.headers.get("link") ?? ""),
  };
}

/** @param {unknown} error */
function transientReadError(error) {
  if (!isObject(error)) return false;
  if (error["retryable"] === true || error["name"] === "TimeoutError") return true;
  const { cause } = error;
  const code = isObject(cause) ? cause["code"] : undefined;
  return (
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "EAI_AGAIN" ||
    code === "UND_ERR_SOCKET"
  );
}

/** @param {string} token @param {typeof fetch} fetchImpl */
function createReader(token, fetchImpl) {
  // One extra GET per check, shared across endpoints and all history pages.
  // PR creation and its single reconciliation lookup deliberately bypass this reader.
  let canRetry = true;
  /** @param {URL} url */
  return async function read(url) {
    try {
      return await requestJson(url, token, fetchImpl);
    } catch (error) {
      if (!canRetry || !transientReadError(error)) throw error;
      canRetry = false;
      await delay(250);
      return requestJson(url, token, fetchImpl);
    }
  };
}

/** @typedef {ReturnType<typeof createReader>} ApiReader */

/** @param {string} apiUrl @param {string} repository @param {string} branch */
function updateEndpoints(apiUrl, repository, branch) {
  const { owner, name } = normalizeRepository(repository);
  const repositoryPath = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const pullsUrl = apiEndpoint(apiUrl, `${repositoryPath}/pulls`);
  const openPullsUrl = new URL(pullsUrl);
  const head = `${owner}:${branch}`;
  openPullsUrl.searchParams.set("state", "open");
  openPullsUrl.searchParams.set("head", head);
  openPullsUrl.searchParams.set("per_page", "1");
  pullsUrl.searchParams.set("head", head);

  return {
    pullsUrl,
    openPullsUrl,
    branchUrl: apiEndpoint(apiUrl, `${repositoryPath}/git/ref/heads/${encodePath(branch)}`),
  };
}

/** @param {URL} url @param {ApiReader} read */
async function readBranchSnapshot(url, read) {
  try {
    const { data } = await read(url);
    const object = isObject(data) ? data["object"] : undefined;
    const sha = isObject(object) ? object["sha"] : null;
    if (!isCommitSha(sha)) throw new Error("GitHub returned invalid metadata for the branch");
    return sha.toLowerCase();
  } catch (error) {
    if (isObject(error) && error["status"] === 404) return "absent";
    throw error;
  }
}

/** @param {URL} url @param {ApiReader} read */
async function latestMergedHead(url, read) {
  url.searchParams.set("state", "closed");
  url.searchParams.set("sort", "created");
  url.searchParams.set("direction", "asc");
  url.searchParams.set("per_page", String(HISTORY_PAGE_SIZE));

  /** @type {unknown[]} */
  const pulls = [];
  for (let page = 1; page <= MAX_HISTORY_PAGES; page += 1) {
    // Ordering by creation time keeps edits to closed PRs from moving them between pages.
    const pageUrl = new URL(url);
    pageUrl.searchParams.set("page", String(page));
    const { data, hasNextPage } = await read(pageUrl);
    if (!isArray(data)) throw new Error("GitHub returned invalid pull-request history");
    pulls.push(...data);
    // Probe beyond a full page even if an intermediary stripped the Link header.
    if (!hasNextPage && data.length < HISTORY_PAGE_SIZE) {
      return newestMergedPullRequest(pulls);
    }
  }

  throw new Error(`Closed pull-request history exceeds the ${MAX_HISTORY_PAGES}-page safety limit`);
}

/** @param {unknown} value @param {() => string} [uuid] */
export function createDelimiter(value, uuid = randomUUID) {
  let delimiter;
  do {
    delimiter = `patchworks_${uuid().replaceAll("-", "")}`;
  } while (String(value).split(/\r?\n/).includes(delimiter));
  return delimiter;
}

/**
 * @param {string | undefined} file
 * @param {Record<string, string | number | boolean | null | undefined>} entries
 * @param {() => string} [uuid]
 */
export function writeCommandFile(file, entries, uuid = randomUUID) {
  if (!file) throw new Error("GitHub command file path is not available");

  for (const [name, rawValue] of Object.entries(entries)) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) {
      throw new Error(`Invalid GitHub output name: ${name}`);
    }
    const value = String(rawValue ?? "");
    const delimiter = createDelimiter(value, uuid);
    appendFileSync(file, `${name}<<${delimiter}\n${value}\n${delimiter}\n`, "utf8");
  }
}

/** @param {unknown} message */
export function writeError(message) {
  console.error(`::error title=Patchworks::${escapeAnnotation(message)}`);
}

/** @param {unknown} message */
export function writeWarning(message) {
  console.warn(`::warning title=Patchworks::${escapeAnnotation(message)}`);
}

/** @param {string | undefined} file @param {string} markdown */
export function appendSummary(file, markdown) {
  if (file) appendFileSync(file, `${markdown.trim()}\n`, "utf8");
}

/** @param {PublishContext & { customToken: boolean }} options */
export async function preflight({
  apiUrl,
  branch,
  customToken,
  fetchImpl = globalThis.fetch,
  repository,
  token,
}) {
  if (!token) {
    return {
      blocked: true,
      message:
        "No GitHub token is available. Grant the workflow contents: write and pull-requests: write permissions, or pass the action's token input.",
      outputs: {
        permission_check: "missing-token",
        pull_request_url: "",
        skip: "false",
        status: "blocked",
      },
    };
  }

  const { pullsUrl, openPullsUrl, branchUrl } = updateEndpoints(apiUrl, repository, branch);
  const read = createReader(token, fetchImpl);
  let pulls;
  try {
    ({ data: pulls } = await read(openPullsUrl));
  } catch (error) {
    return {
      blocked: true,
      message:
        "Patchworks could not check for an existing update pull request. It stopped before checkout so it would not overwrite human conflict resolutions. " +
        (error instanceof Error ? error.message : String(error)),
      outputs: {
        permission_check: "unknown",
        pull_request_url: "",
        skip: "false",
        status: "blocked",
      },
    };
  }

  if (!isArray(pulls)) {
    throw new Error("GitHub returned an invalid pull request response");
  }

  if (pulls.length > 0) {
    const pull = pulls[0];
    const htmlUrl = isObject(pull) ? pull["html_url"] : undefined;
    const url = typeof htmlUrl === "string" ? htmlUrl : "";
    return {
      blocked: false,
      message: url
        ? `An open Patchworks pull request already exists: ${url}`
        : "An open Patchworks pull request already exists.",
      outputs: {
        permission_check: customToken ? "custom-token" : "not-needed",
        pull_request_url: url,
        skip: "true",
        status: "pull-request-open",
      },
    };
  }

  let branchSnapshot;
  try {
    branchSnapshot = await readBranchSnapshot(branchUrl, read);
  } catch (error) {
    return blockedPreflight(
      `Patchworks could not determine whether update branch ${JSON.stringify(branch)} already exists. It stopped before checkout to preserve any orphaned or human commits. ${error instanceof Error ? error.message : String(error)}`,
      customToken,
    );
  }

  if (branchSnapshot !== "absent") {
    let mergedHead;
    try {
      mergedHead = await latestMergedHead(pullsUrl, read);
    } catch (error) {
      return blockedPreflight(
        `Patchworks found update branch ${JSON.stringify(branch)} without an open pull request, but could not verify its merged pull-request history. It stopped before checkout to preserve the branch. ${error instanceof Error ? error.message : String(error)}`,
        customToken,
      );
    }

    if (mergedHead !== branchSnapshot) {
      const expected = mergedHead
        ? ` The newest merged pull request ended at ${mergedHead}, while the branch is at ${branchSnapshot}.`
        : " No merged pull request for this branch was found.";
      return blockedPreflight(
        `Update branch ${JSON.stringify(branch)} exists without an open pull request, and Patchworks cannot prove it is an untouched branch left by the newest merged pull request.${expected} Inspect, rename, or delete the branch deliberately before retrying; Patchworks will not overwrite possible orphaned or human commits.`,
        customToken,
      );
    }
  }

  return {
    blocked: false,
    ...(customToken ? {} : { message: defaultTokenWarning() }),
    outputs: {
      branch_snapshot: branchSnapshot,
      permission_check: permissionCheck(customToken),
      pull_request_url: "",
      skip: "false",
      status: "ready",
    },
  };
}

/** @param {PublishContext & { expectedBranch: string }} options */
export async function guardPublish({
  apiUrl,
  branch,
  expectedBranch,
  fetchImpl = globalThis.fetch,
  repository,
  token,
}) {
  verifyPublishSnapshot(token, expectedBranch);
  const read = createReader(token, fetchImpl);
  const { branchUrl, openPullsUrl } = updateEndpoints(apiUrl, repository, branch);
  await checkOpenPulls(openPullsUrl, read);
  const branchSnapshot = await readBranchSnapshot(branchUrl, read);
  if (branchSnapshot !== expectedBranch) {
    throw new Error(
      `Update branch ${JSON.stringify(branch)} changed after preflight (expected ${expectedBranch}, found ${branchSnapshot}). Rerun the update to recheck branch safety.`,
    );
  }
}

/** @param {string} token @param {string} expectedBranch */
export function verifyPublishSnapshot(token, expectedBranch) {
  if (!token || (expectedBranch !== "absent" && !isCommitSha(expectedBranch))) {
    throw new Error(
      "Patchworks cannot verify the update branch without a token and a valid preflight branch snapshot",
    );
  }
}

/** @param {PublishContext} options */
export function ensureNoOpenPull({
  apiUrl,
  branch,
  fetchImpl = globalThis.fetch,
  repository,
  token,
}) {
  const { openPullsUrl } = updateEndpoints(apiUrl, repository, branch);
  return checkOpenPulls(openPullsUrl, createReader(token, fetchImpl));
}

/** @param {URL} openPullsUrl @param {ApiReader} read */
async function checkOpenPulls(openPullsUrl, read) {
  const { data: pulls } = await read(openPullsUrl);
  if (!isArray(pulls)) {
    throw new Error("GitHub returned an invalid pull request response");
  }
  if (pulls.length > 0) {
    throw new Error(
      "An open Patchworks pull request appeared after preflight. Rerun the update to pick up the existing pull request.",
    );
  }
}

/** @param {unknown} value @param {string} repository @param {string} ref */
function matchesPullRef(value, repository, ref) {
  if (!isObject(value) || value["ref"] !== ref) return false;
  const { repo } = value;
  const fullName = isObject(repo) ? repo["full_name"] : undefined;
  return typeof fullName === "string" && fullName.toLowerCase() === repository.toLowerCase();
}

/**
 * @param {unknown} pull
 * @param {{ repository: string, branch: string, base: string, sha: string }} expected
 */
function publishedPullOutputs(pull, { repository, branch, base, sha }) {
  if (!isObject(pull)) return null;
  const { state, head, base: pullBase, html_url: htmlUrl, number } = pull;
  if (
    state !== "open" ||
    !isObject(head) ||
    !matchesPullRef(head, repository, branch) ||
    head["sha"] !== sha ||
    !matchesPullRef(pullBase, repository, base) ||
    typeof htmlUrl !== "string" ||
    !htmlUrl ||
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1
  ) {
    return null;
  }
  return {
    "pull-request-number": number,
    "pull-request-operation": "created",
    "pull-request-url": htmlUrl,
  };
}

/** @param {PublishContext & { base: string, body: string, title: string, sha: string }} options */
export async function createUpdatePull({
  apiUrl,
  base,
  body,
  branch,
  fetchImpl = globalThis.fetch,
  repository,
  sha,
  title,
  token,
}) {
  const { pullsUrl, openPullsUrl } = updateEndpoints(apiUrl, repository, branch);
  pullsUrl.search = "";
  const expected = { repository, branch, base, sha };
  try {
    const { data } = await requestJson(pullsUrl, token, fetchImpl, {
      head: branch,
      base,
      title,
      body,
    });
    const outputs = publishedPullOutputs(data, expected);
    if (outputs) return outputs;
    throw new Error("GitHub returned unexpected metadata for the created pull request");
  } catch (error) {
    const status = isObject(error) ? error["status"] : undefined;
    if (typeof status === "number" && status < 500 && ![408, 409, 422].includes(status)) {
      throw error;
    }

    // A lost response or duplicate-PR error can leave an open PR. Reconcile via GET only.
    openPullsUrl.searchParams.set("base", base);
    try {
      const { data } = await requestJson(openPullsUrl, token, fetchImpl);
      const outputs =
        isArray(data) && data.length === 1 ? publishedPullOutputs(data[0], expected) : null;
      if (outputs) return outputs;
    } catch (readError) {
      throw new Error(
        "Pull-request creation could not be confirmed. The follow-up lookup failed: " +
          (readError instanceof Error ? readError.message : String(readError)),
        { cause: readError },
      );
    }
    throw error;
  }
}

/** @param {string} workspace */
function readTemplateRepository(workspace) {
  try {
    const configPath = join(workspace, ".patchworks.json");
    const configState = lstatSync(configPath);
    if (
      configState.isSymbolicLink() ||
      !configState.isFile() ||
      configState.size > MAX_CONFIG_BYTES
    ) {
      return "";
    }
    /** @type {unknown} */
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    const template = isObject(config) ? config["template"] : undefined;
    const repository = isObject(template) ? template["repository"] : undefined;
    return typeof repository === "string" ? repository : "";
  } catch {
    return "";
  }
}

/** @param {string} repository @param {string} serverUrl @param {string} token @returns {[string, string][]} */
function templateAuthentication(repository, serverUrl, token) {
  if (!repository || !token) return [];

  let server;
  try {
    server = new URL(serverUrl);
  } catch {
    return [];
  }
  if (server.protocol !== "https:" || server.username || server.password) {
    return [];
  }

  const serverHost = server.host.toLowerCase();
  const serverHostname = server.hostname.toLowerCase();
  let rewriteFrom = "";
  let authenticated = false;

  try {
    const repositoryUrl = new URL(repository);
    if (
      repositoryUrl.protocol === "https:" &&
      !repositoryUrl.username &&
      !repositoryUrl.password &&
      repositoryUrl.host.toLowerCase() === serverHost
    ) {
      authenticated = true;
    } else if (
      repositoryUrl.protocol === "ssh:" &&
      repositoryUrl.username === "git" &&
      !repositoryUrl.password &&
      repositoryUrl.hostname.toLowerCase() === serverHostname
    ) {
      const match = /^ssh:\/\/git@[^/]+\//i.exec(repository);
      if (match) {
        authenticated = true;
        rewriteFrom = match[0];
      }
    }
  } catch {
    const match = /^git@([^:]+):/.exec(repository);
    if (match?.[1]?.toLowerCase() === serverHostname) {
      authenticated = true;
      rewriteFrom = match[0];
    }
  }

  if (!authenticated) return [];

  const serverOrigin = server.origin;
  const authentication = Buffer.from(`x-access-token:${token}`).toString("base64");
  /** @type {[string, string][]} */
  const entries = [[`http.${serverOrigin}/.extraheader`, `AUTHORIZATION: basic ${authentication}`]];
  if (rewriteFrom) entries.push([`url.${serverOrigin}/.insteadOf`, rewriteFrom]);
  return entries;
}

/** @param {NodeJS.ProcessEnv} env @param {[string, string][]} entries */
function appendGitConfig(env, entries) {
  const count = Number.parseInt(env["GIT_CONFIG_COUNT"] ?? "0", 10);
  const startIndex = Number.isFinite(count) && count >= 0 ? count : 0;
  entries.forEach(([key, value], offset) => {
    const index = startIndex + offset;
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  if (entries.length > 0) {
    env["GIT_CONFIG_COUNT"] = String(startIndex + entries.length);
  }
}

/** @param {string} actionPath @param {string} requestedSpec */
export function resolvePackageSpec(actionPath, requestedSpec) {
  if (requestedSpec) {
    const hasControlCharacter = Array.from(requestedSpec).some((character) => {
      const code = character.codePointAt(0);
      return code !== undefined && (code < 32 || code === 127);
    });
    if (requestedSpec.length > 2_048 || /^[\s-]/.test(requestedSpec) || hasControlCharacter) {
      throw new Error("patchworks-package must be a single safe npm package spec");
    }
    return requestedSpec;
  }

  const manifestPath = join(actionPath, "packages", "patchworks", "package.json");
  /** @type {unknown} */
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const { name, version } = isObject(manifest) ? manifest : {};
  if (name !== "patchworks" || typeof version !== "string") {
    throw new Error(`Invalid Patchworks package manifest at ${manifestPath}`);
  }
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid Patchworks package version: ${version}`);
  }
  return `patchworks@${version}`;
}

/**
 * @param {object} options
 * @param {string} options.actionPath
 * @param {string | undefined} options.githubOutput
 * @param {string} options.packageSpec
 * @param {string} [options.serverUrl]
 * @param {typeof spawnSync} [options.spawn]
 * @param {string} options.token
 * @param {string} options.workspace
 */
export function runUpdate({
  actionPath,
  githubOutput,
  packageSpec,
  serverUrl = "https://github.com",
  spawn = spawnSync,
  token,
  workspace,
}) {
  const resolvedPackage = resolvePackageSpec(actionPath, packageSpec);
  const reportDirectory = mkdtempSync(join(tmpdir(), "patchworks-action-"));
  const reportPath = join(reportDirectory, "report.json");
  writeCommandFile(githubOutput, { report_path: reportPath });

  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    GITHUB_WORKSPACE: workspace,
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_ignore_scripts: "true",
    npm_config_registry: NPM_REGISTRY,
    npm_config_update_notifier: "false",
  };
  delete env["GITHUB_TOKEN"];
  delete env["PATCHWORKS_TOKEN"];

  // Older CLIs use Git's default rename detection in their changed-file list.
  // Keep both endpoints visible to collection and the workflow permission guard.
  appendGitConfig(env, [
    ...templateAuthentication(readTemplateRepository(workspace), serverUrl, token),
    ["diff.renames", "false"],
  ]);

  const result = spawn(
    "npm",
    [
      "exec",
      `--registry=${NPM_REGISTRY}`,
      "--yes",
      `--package=${resolvedPackage}`,
      "--",
      "patchworks",
      "update",
      "--report",
      reportPath,
    ],
    { cwd: reportDirectory, env, stdio: "inherit" },
  );

  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Patchworks CLI exited with status ${result.status ?? "unknown"}`);
  }

  return { reportPath, resolvedPackage };
}

/** @param {string[]} files */
export function changedPathsDigest(files) {
  return createHash("sha256")
    .update(JSON.stringify([...new Set(files)].sort()))
    .digest("hex");
}

/** @param {string} rawDiff */
export function indexChanges(rawDiff) {
  const records = rawDiff.split("\0");
  const changes = [];
  for (let index = 0; index < records.length - 1; index += 2) {
    const [oldMode, newMode] = records[index]?.slice(1).split(" ") ?? [];
    const path = records[index + 1];
    if (!path || !oldMode || !newMode) {
      throw new Error("Unable to parse the prepared Git index");
    }
    changes.push({ oldMode, newMode, path });
  }
  return changes;
}

/** @param {ReturnType<typeof indexChanges>} changes */
export function removedGitlinkDirectories(changes) {
  return new Set(
    changes
      .filter(({ oldMode, newMode }) => oldMode === "160000" && newMode === "000000")
      .map(({ path }) => `${path}/`),
  );
}

/** @param {string} workspace @param {typeof spawnSync} spawn @param {string[]} args */
function readCheckout(workspace, spawn, args) {
  const result = spawn("git", args, { cwd: workspace, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed with status ${result.status ?? "unknown"}`);
  }
  return result.stdout ?? "";
}

/** @param {string} workspace @param {typeof spawnSync} [spawn] */
export function readChangedPaths(workspace, spawn = spawnSync) {
  return parseGitStatus(
    readCheckout(workspace, spawn, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--no-renames",
      "--ignore-submodules=none",
    ]),
  );
}

/** @param {string[]} files @param {string} workspace @param {typeof spawnSync} spawn @returns {Set<string>} */
function retainedCheckouts(files, workspace, spawn) {
  if (!files.some((file) => file.endsWith("/"))) return new Set();
  const diff = readCheckout(workspace, spawn, [
    "diff",
    "--cached",
    "--raw",
    "--no-color",
    "--no-renames",
    "--ignore-submodules=none",
    "-z",
  ]);
  return removedGitlinkDirectories(indexChanges(diff));
}

/** @param {{ reportPath: string, workspace: string, spawn?: typeof spawnSync }} options */
export function collectReport({ reportPath, workspace, spawn = spawnSync }) {
  /** @type {unknown} */
  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Patchworks did not produce a valid report at ${reportPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  if (!isObject(report)) {
    throw new Error("Patchworks report must be a JSON object");
  }

  const checkoutPaths = readChangedPaths(workspace, spawn);
  // After a staged gitlink deletion, Git can also report the on-disk checkout
  // as "?? path/". Older CLIs include that directory in changedFiles. Bind the
  // deletion itself to the digest, never the retained repository or its files.
  const retained = retainedCheckouts(checkoutPaths, workspace, spawn);
  const changedFiles = checkoutPaths.filter((file) => !retained.has(file));
  const engineStatusValue = reportValue(report, "status", "status");
  const engineStatus = typeof engineStatusValue === "string" ? engineStatusValue : "";
  const reportedRejectFiles = safeJsonArray(
    reportValue(report, "rejectFiles", "reject_files"),
  ).filter(isRejectArtifact);
  // A template can itself contain .rej files. Keep the status fallback for
  // legacy reports, but distinguish named template files from generated rejects.
  const declaredPaths = reportValue(report, "changedFiles", "changed_files");
  const reportedPaths = new Set(safeJsonArray(declaredPaths).filter((file) => !retained.has(file)));
  const digest = changedPathsDigest(changedFiles);
  // Fall back to status only for older reports without a changed-file list.
  // The checkout can change both before collection and before publication.
  if (
    declaredPaths !== undefined &&
    (!isArray(declaredPaths) ||
      !declaredPaths.every((file) => typeof file === "string") ||
      changedPathsDigest([...reportedPaths, ...reportedRejectFiles]) !== digest)
  ) {
    throw new Error(
      "The checkout paths do not match the Patchworks CLI report. Review the checkout and ignore rules before rerunning.",
    );
  }
  const discoveredRejects = changedFiles.filter(
    (file) =>
      isRejectArtifact(file) &&
      (file.startsWith(".patchworks-rejects/") || !reportedPaths.has(file)),
  );
  const rejectFiles = [...new Set([...discoveredRejects, ...reportedRejectFiles])].sort();
  const reportedHadConflicts = reportValue(report, "hadConflicts", "had_conflicts") === true;
  const hadConflicts =
    reportedHadConflicts || engineStatus === "conflicts" || rejectFiles.length > 0;
  const workflowFiles = changedFiles.filter(
    (file) => file.startsWith(WORKFLOW_PREFIX) && /\.ya?ml$/i.test(basename(file)),
  );
  const reportedHasChanges = reportValue(report, "hasChanges", "has_changes") === true;
  const hasChanges = changedFiles.length > 0 || reportedHasChanges || hadConflicts;
  const cleanStatus = hasChanges ? "updates-ready" : "up-to-date";
  const status = hadConflicts ? "conflicts" : cleanStatus;

  const rawBody = reportValue(report, "prBody", "pr_body");
  // Older CLIs classify all .rej paths as conflicts, including template files.
  const guidance = rejectFiles.some((file) => !file.startsWith(".patchworks-rejects/"))
    ? "Review each `.rej` file. Keep files that belong to the template and remove only generated rejects after resolving them."
    : "";
  const conflictMessage =
    rejectFiles.length > 0
      ? "Resolve the conflicts and remove generated artifacts under `.patchworks-rejects/<commit>/` before merging."
      : "Patchworks reported conflicts, but no reject artifact paths were available. Inspect the update before merging.";
  const warning = hadConflicts ? [conflictMessage, guidance].filter(Boolean).join(" ") : "";
  const prBody = replaceRejectSection(
    typeof rawBody === "string" ? rawBody : "",
    rejectFiles,
    hadConflicts,
    guidance,
  );

  const commitMessage = reportValue(report, "commitMessage", "commit_message");
  const prTitle = reportValue(report, "prTitle", "pr_title");
  if (hasChanges && (typeof commitMessage !== "string" || !commitMessage.trim())) {
    throw new Error("Patchworks report is missing commitMessage");
  }
  if (hasChanges && (typeof prTitle !== "string" || !prTitle.trim())) {
    throw new Error("Patchworks report is missing prTitle");
  }

  return {
    changedFiles,
    report,
    warning,
    summary: [
      "### Patchworks update",
      "",
      `- Status: **${status}**`,
      `- Changed files: ${changedFiles.length}`,
      `- Reject artifacts: ${rejectFiles.length}`,
      `- Workflow files: ${workflowFiles.length}`,
      ...(warning ? ["", warning] : []),
    ].join("\n"),
    outputs: {
      changed_paths_digest: digest,
      commit_message: typeof commitMessage === "string" ? commitMessage : "",
      current_commit: commitOutput(reportValue(report, "currentCommit", "current_commit")),
      engine_status: engineStatus,
      has_changes: hasChanges ? "true" : "false",
      has_rejects: rejectFiles.length > 0 ? "true" : "false",
      had_conflicts: hadConflicts ? "true" : "false",
      next_commit: commitOutput(reportValue(report, "nextCommit", "next_commit")),
      pr_body: prBody,
      pr_title: typeof prTitle === "string" ? prTitle : "",
      reject_files: rejectFiles.join("\n"),
      reject_files_json: JSON.stringify(rejectFiles),
      status,
      workflow_changes: workflowFiles.length > 0 ? "true" : "false",
      workflow_files: workflowFiles.join("\n"),
      workflow_files_json: JSON.stringify(workflowFiles),
    },
  };
}

/** @param {{ customToken: boolean, workflowFiles: string[] }} options */
export function guardWorkflowChanges({ customToken, workflowFiles }) {
  if (!customToken && workflowFiles.length > 0) {
    const listedFiles = workflowFiles.map((file) => `- ${displayPath(file)}`).join("\n");
    return {
      blocked: true,
      message:
        "This update changes GitHub Actions workflow files, which GITHUB_TOKEN cannot push. Pass a GitHub App token or fine-grained PAT through the Patchworks action's token input with Contents, Pull requests, and Workflows write access. Changed workflow files:\n" +
        listedFiles,
    };
  }
  return { blocked: false };
}

/** @param {string} value */
export function parseWorkflowFiles(value) {
  /** @type {unknown} */
  const parsed = JSON.parse(value || "[]");
  return safeJsonArray(parsed);
}
