import assert from "node:assert/strict";
import type {
  SpawnSyncOptions,
  SpawnSyncOptionsWithBufferEncoding,
  SpawnSyncOptionsWithStringEncoding,
  SpawnSyncReturns,
} from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import {
  appendSummary,
  collectReport,
  createDelimiter,
  guardPublish,
  guardWorkflowChanges,
  parseWorkflowFiles,
  preflight,
  readChangedPaths,
  resolvePackageSpec,
  runUpdate,
  writeCommandFile,
  writeError,
  writeWarning,
} from "./runtime.mjs";

function response(status: number, body: unknown, headers: ResponseInit["headers"] = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

function fetchCall(fetchImpl: Mock<typeof fetch>, index: number) {
  const call = fetchImpl.mock.calls[index];
  assert.ok(call, `Expected fetch call ${index + 1}`);
  const [url, request] = call;
  assert.ok(url instanceof URL);
  assert.ok(request);
  return { url, request };
}

type SpawnFixture = {
  status?: number | null;
  stdout?: string | null;
  error?: Error;
};

function mockSpawn({ status = 0, stdout = "", error }: SpawnFixture = {}) {
  type Call = [
    command: string,
    argsOrOptions?: readonly string[] | SpawnSyncOptions,
    options?: SpawnSyncOptions,
  ];
  const calls = vi.fn<(...call: Call) => void>();

  // Match spawnSync's string and Buffer results so the same fixture can serve git and npm.
  function spawn(
    command: string,
    options: SpawnSyncOptionsWithStringEncoding,
  ): SpawnSyncReturns<string>;
  function spawn(
    command: string,
    args: readonly string[],
    options: SpawnSyncOptionsWithStringEncoding,
  ): SpawnSyncReturns<string>;
  function spawn(
    command: string,
    argsOrOptions?: readonly string[] | SpawnSyncOptionsWithBufferEncoding,
    options?: SpawnSyncOptionsWithBufferEncoding,
  ): SpawnSyncReturns<Buffer<ArrayBuffer>>;
  function spawn(...call: Call): SpawnSyncReturns<string | Buffer<ArrayBuffer>>;
  function spawn(...call: Call): SpawnSyncReturns<string | Buffer<ArrayBuffer>> {
    calls(...call);
    const [, argsOrOptions, options] = call;
    const encoding = argsOrOptions && !("length" in argsOrOptions)
      ? argsOrOptions.encoding
      : options?.encoding;
    const output = encoding && encoding !== "buffer" ? stdout ?? "" : Buffer.from(stdout ?? "");
    const stderr = typeof output === "string" ? "" : Buffer.alloc(0);
    const result = {
      pid: 1,
      output: [null, output, stderr],
      stdout: output,
      stderr,
      status,
      signal: null,
      ...(error && { error }),
    };
    // Node's type declares stdout as present, but git status also handles its absence.
    if (stdout === null) Reflect.deleteProperty(result, "stdout");
    return result;
  }

  function updateCall() {
    const call = calls.mock.calls[0];
    assert.ok(call, "Expected the CLI to spawn");
    const [command, args, options] = call;
    assert.ok(args && "length" in args, "Expected the CLI arguments");
    assert.ok(options?.env, "Expected the CLI environment");
    return { command, args, cwd: options.cwd, env: options.env };
  }

  return { spawn, calls, updateCall };
}

function outputFile() {
  const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
  return join(directory, "output.txt");
}

function writeConfig(directory: string, repository: string) {
  writeFileSync(
    join(directory, ".patchworks.json"),
    JSON.stringify({
      commit: "a".repeat(40),
      template: { branch: "main", repository },
      version: "1.2.3",
    }),
  );
}

describe("GitHub command files", () => {
  it("chooses a delimiter that cannot be injected by multiline report data", () => {
    const ids = ["collision", "safe"];
    const value = "body\npatchworks_collision\nnext";
    expect(createDelimiter(value, () => {
      const id = ids.shift();
      assert.ok(id, "Expected another delimiter candidate");
      return id;
    })).toBe("patchworks_safe");

    const file = outputFile();
    writeCommandFile(file, { pr_body: value }, () => "safe");
    expect(readFileSync(file, "utf8")).toBe(
      "pr_body<<patchworks_safe\nbody\npatchworks_collision\nnext\npatchworks_safe\n",
    );
  });

  it("rejects output names that could inject commands", () => {
    expect(() =>
      writeCommandFile(outputFile(), { "safe\nINJECTED": "value" }),
    ).toThrow("Invalid GitHub output name");
  });

  it("requires a command file and serializes nullish values as empty strings", () => {
    expect(() => writeCommandFile("", { safe: "value" })).toThrow(
      "GitHub command file path is not available",
    );

    const file = outputFile();
    writeCommandFile(file, { empty: null }, () => "fixed");
    expect(readFileSync(file, "utf8")).toBe(
      "empty<<patchworks_fixed\n\npatchworks_fixed\n",
    );
  });

  it("escapes annotations and appends trimmed job summaries", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    writeError("50%:\r\n,failed");
    writeWarning(42);

    expect(error).toHaveBeenCalledWith(
      "::error title=Patchworks::50%25%3A%0D%0A%2Cfailed",
    );
    expect(warning).toHaveBeenCalledWith("::warning title=Patchworks::42");

    const file = outputFile();
    appendSummary(file, "  ### Result  \n");
    appendSummary("", "ignored");
    expect(readFileSync(file, "utf8")).toBe("### Result\n");
  });
});

describe("GitHub API read retries", () => {
  const options = {
    apiUrl: "https://api.github.test",
    branch: "patchworks/update",
    customToken: true,
    repository: "owner/repo",
    token: "secret",
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries network errors and timeouts on the same authenticated read with fresh timeouts", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"))
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(response(404, { message: "Not Found" }));
    const result = preflight({ ...options, fetchImpl });

    await vi.advanceTimersByTimeAsync(249);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(499);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);

    await expect(result).resolves.toMatchObject({
      blocked: false,
      outputs: { branch_snapshot: "absent", status: "ready" },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    const firstRead = fetchCall(fetchImpl, 0);
    const reads = [firstRead, fetchCall(fetchImpl, 1), fetchCall(fetchImpl, 2)];
    for (const { url, request } of reads) {
      expect(url).toBe(firstRead.url);
      expect(request).toMatchObject({
        method: "GET",
        cache: "no-store",
        headers: { Authorization: "Bearer secret" },
      });
    }
    expect(new Set(reads.map(({ request }) => request.signal)).size).toBe(3);
    expect(timeout.mock.calls).toEqual([[10_000], [10_000], [10_000], [10_000]]);
  });

  it.each([
    [429, "1", 1_000],
    [503, "Thu, 01 Jan 2026 00:00:02 GMT", 2_000],
  ])("honors Retry-After on status %s", async (status, retryAfter, delay) => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(status, {}, { "Retry-After": retryAfter }))
      .mockResolvedValueOnce(response(200, [{}]));
    const result = preflight({ ...options, fetchImpl });

    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(result).resolves.toMatchObject({
      blocked: false,
      outputs: { status: "pull-request-open" },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(["3", "Thu, 01 Jan 2026 00:00:03 GMT", "0.5", "", "Invalid Date"])(
    "fails closed when Retry-After %j cannot be honored",
    async (retryAfter) => {
      const fetchImpl = vi.fn<typeof fetch>(async () => response(503, {}, { "Retry-After": retryAfter }));
      const result = await preflight({ ...options, fetchImpl });

      expect(result.blocked).toBe(true);
      expect(result.message).toContain("Retry-After");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    [401, { "Retry-After": "1" }],
    [403, { "Retry-After": "1" }],
    [429, {}],
    [429, { "Retry-After": "1", "X-RateLimit-Remaining": "0" }],
  ])("fails closed on status %s when retry is unsafe", async (status, headers) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => response(status, { message: "Denied" }, headers));
    const result = await preflight({ ...options, fetchImpl });

    expect(result.blocked).toBe(true);
    expect(result.message).toContain(`GitHub API request failed (${status}): Denied`);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails closed after three upstream failures", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => response(502, { message: "Unavailable" }));
    const result = preflight({ ...options, fetchImpl });

    await vi.runAllTimersAsync();

    await expect(result).resolves.toMatchObject({
      blocked: true,
      message: expect.stringContaining("GitHub API request failed (502): Unavailable"),
      outputs: { status: "blocked" },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails closed when the publish guard exhausts retries on the branch ref", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => response(503, { message: "Unavailable" }))
      .mockResolvedValueOnce(response(200, []));

    await Promise.all([
      expect(guardPublish({ ...options, expectedBranch: "absent", fetchImpl }))
        .rejects.toThrow("GitHub API request failed (503)"),
      vi.runAllTimersAsync(),
    ]);

    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(fetchCall(fetchImpl, 1).url).toBe(fetchCall(fetchImpl, 3).url);
  });

  it("retries an interrupted response body before checking the branch", async () => {
    const interrupted = response(200, []);
    vi.spyOn(interrupted, "text").mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"));
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(interrupted)
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(response(404, { message: "Not Found" }));
    const result = preflight({ ...options, fetchImpl });

    await vi.runAllTimersAsync();

    await expect(result).resolves.toMatchObject({ blocked: false });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchCall(fetchImpl, 0).url).toBe(fetchCall(fetchImpl, 1).url);
  });
});

describe("preflight", () => {
  const base = {
    apiUrl: "https://api.github.test",
    branch: "patchworks/update",
    repository: "owner/repo",
    token: "secret",
  };

  it("blocks immediately when no token is available", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await preflight({
      ...base,
      customToken: false,
      fetchImpl,
      token: "",
    });

    expect(result).toMatchObject({
      blocked: true,
      outputs: {
        permission_check: "missing-token",
        status: "blocked",
      },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects malformed repository identifiers", async () => {
    await expect(
      preflight({
        ...base,
        customToken: false,
        fetchImpl: vi.fn<typeof fetch>(),
        repository: "owner/repo/extra",
      }),
    ).rejects.toThrow("Invalid GitHub repository identifier");
  });

  it("stops before checkout when an update pull request is already open", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      response(200, [{ html_url: "https://github.test/owner/repo/pull/7" }]),
    );
    const result = await preflight({
      ...base,
      customToken: false,
      fetchImpl,
    });

    expect(result.outputs).toMatchObject({
      pull_request_url: "https://github.test/owner/repo/pull/7",
      skip: "true",
      status: "pull-request-open",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("handles an open pull request without a usable URL", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => response(200, [{}]));
    const result = await preflight({
      ...base,
      customToken: true,
      fetchImpl,
    });

    expect(result.message).toBe("An open Patchworks pull request already exists.");
    expect(result.outputs).toMatchObject({
      permission_check: "custom-token",
      pull_request_url: "",
      skip: "true",
    });
  });

  it("rejects a non-array pull request response", async () => {
    await expect(
      preflight({
        ...base,
        customToken: false,
        fetchImpl: vi.fn<typeof fetch>(async () => response(200, { items: [] })),
      }),
    ).rejects.toThrow("invalid pull request response");
  });

  it("uses a custom token without attempting the unavailable settings API", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(response(404, { message: "Not Found" }));
    const result = await preflight({
      ...base,
      customToken: true,
      fetchImpl,
    });

    expect(result.blocked).toBe(false);
    expect(result.message).toBeUndefined();
    expect(result.outputs.permission_check).toBe("custom-token");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("warns honestly when GITHUB_TOKEN settings and unattended CI cannot be verified", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(response(404, { message: "Not Found" }));
    const result = await preflight({
      ...base,
      customToken: false,
      fetchImpl,
    });

    expect(result.blocked).toBe(false);
    expect(result.outputs.permission_check).toBe("not-verifiable");
    expect(result.message).toContain("does not grant this token the Administration permission");
    expect(result.message).toContain(
      "Settings > Actions > General > Workflow permissions",
    );
    expect(result.message).toContain("do not trigger normal unattended CI");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("preserves a GitHub Enterprise API path and sends authenticated requests", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(response(404, { message: "Not Found" }));
    const result = await preflight({
      ...base,
      apiUrl: "https://github.enterprise.test/api/v3",
      branch: "patchworks/update",
      customToken: true,
      fetchImpl,
    });

    expect(result).toMatchObject({
      blocked: false,
      outputs: { permission_check: "custom-token", status: "ready" },
    });
    const { url: pullsUrl, request } = fetchCall(fetchImpl, 0);
    expect(String(pullsUrl)).toBe(
      "https://github.enterprise.test/api/v3/repos/owner/repo/pulls?state=open&head=owner%3Apatchworks%2Fupdate&per_page=1",
    );
    expect(request.headers).toMatchObject({
      Authorization: "Bearer secret",
      "X-GitHub-Api-Version": "2022-11-28",
    });
    expect(String(fetchCall(fetchImpl, 1).url)).toBe(
      "https://github.enterprise.test/api/v3/repos/owner/repo/git/ref/heads/patchworks/update",
    );
  });

  it("reuses only an update branch matching the newest merged pull request head", async () => {
    const currentSha = "c".repeat(40);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(
        response(200, { object: { sha: currentSha } }),
      )
      .mockResolvedValueOnce(
        response(200, [
          {
            head: { sha: "a".repeat(40) },
            merged_at: "2025-01-01T00:00:00Z",
          },
          {
            head: { sha: "d".repeat(40) },
            merged_at: null,
          },
          {
            head: { sha: currentSha },
            merged_at: "2026-01-01T00:00:00Z",
          },
        ]),
      );
    const result = await preflight({
      ...base,
      customToken: true,
      fetchImpl,
    });

    expect(result).toMatchObject({
      blocked: false,
      outputs: {
        branch_snapshot: currentSha,
        permission_check: "custom-token",
        status: "ready",
      },
    });
    const closedPullsUrl = fetchCall(fetchImpl, 2).url;
    expect(closedPullsUrl.searchParams.get("state")).toBe("closed");
    expect(closedPullsUrl.searchParams.get("head")).toBe(
      "owner:patchworks/update",
    );
    expect(closedPullsUrl.searchParams.get("per_page")).toBe("100");
  });

  it.each([
    ["full page", 100, undefined],
    ["next link", 1, { Link: '<https://api.github.test/repos/owner/repo/pulls?page=2>; rel="next"' }],
  ])("checks later pages after a %s before certifying a stale branch", async (_label, size, headers) => {
    const branchHead = "a".repeat(40);
    const newerHead = "b".repeat(40);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(response(200, { object: { sha: branchHead } }))
      .mockResolvedValueOnce(response(200, [
        { head: { sha: branchHead }, merged_at: "2025-01-01T00:00:00Z" },
        ...Array.from({ length: size - 1 }, () => ({ merged_at: null })),
      ], headers))
      .mockResolvedValueOnce(response(200, [
        { head: { sha: newerHead }, merged_at: "2026-01-01T00:00:00Z" },
      ]));

    const result = await preflight({ ...base, customToken: true, fetchImpl });

    expect(result.blocked).toBe(true);
    expect(result.message).toContain(newerHead);
    expect(fetchImpl.mock.calls.slice(2).map(([url]) => {
      assert.ok(url instanceof URL);
      return url.searchParams.get("page");
    }))
      .toEqual(["1", "2"]);
  });

  it("fails closed at the history limit even if the branch matches a merge found so far", async () => {
    const branchHead = "a".repeat(40);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(response(200, { object: { sha: branchHead } }))
      .mockImplementation(async () => response(200, [
        { head: { sha: branchHead }, merged_at: "2025-01-01T00:00:00Z" },
        ...Array.from({ length: 99 }, () => ({ merged_at: null })),
      ]));

    const result = await preflight({ ...base, customToken: true, fetchImpl });

    expect(result.blocked).toBe(true);
    expect(result.message).toContain("10-page safety limit");
    expect(fetchImpl).toHaveBeenCalledTimes(12);
  });

  it.each([
    [
      "a malformed merge",
      { head: { sha: "invalid" }, merged_at: "2026-01-01T00:00:00Z" },
      "invalid pull-request history",
    ],
    [
      "two different heads at the same merge time",
      { head: { sha: "b".repeat(40) }, merged_at: "2025-01-01T00:00:00Z" },
      "latest merge time",
    ],
  ])("fails closed when history contains %s", async (_label, extraPull, message) => {
    const branchHead = "a".repeat(40);
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(response(200, { object: { sha: branchHead } }))
      .mockResolvedValueOnce(response(200, [
        { head: { sha: branchHead }, merged_at: "2025-01-01T00:00:00Z" },
        extraPull,
      ]));

    const result = await preflight({ ...base, customToken: true, fetchImpl });

    expect(result.blocked).toBe(true);
    expect(result.message).toContain(message);
  });

  it("blocks an orphan branch whose head differs from the newest merged pull request", async () => {
    const branchHead = "b".repeat(40);
    const mergedHead = "a".repeat(40);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(
        response(200, { object: { sha: branchHead } }),
      )
      .mockResolvedValueOnce(
        response(200, [
          { head: { sha: mergedHead }, merged_at: "2026-01-01T00:00:00Z" },
        ]),
      );
    const result = await preflight({
      ...base,
      customToken: true,
      fetchImpl,
    });

    expect(result.blocked).toBe(true);
    expect(result.outputs.status).toBe("blocked");
    expect(result.message).toContain("cannot prove it is an untouched branch");
    expect(result.message).toContain(mergedHead);
    expect(result.message).toContain(branchHead);
  });

  it("blocks an existing branch with no merged pull request history", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(
        response(200, { object: { sha: "b".repeat(40) } }),
      )
      .mockResolvedValueOnce(
        response(200, [
          { head: { sha: "b".repeat(40) }, merged_at: null },
        ]),
      );
    const result = await preflight({
      ...base,
      customToken: false,
      fetchImpl,
    });

    expect(result.blocked).toBe(true);
    expect(result.outputs.permission_check).toBe("not-verifiable");
    expect(result.message).toContain("No merged pull request");
    expect(result.message).toContain("stopped before checkout to preserve the branch");
  });

  it("fails closed on invalid existing-branch metadata", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(response(200, { object: {} }));
    const result = await preflight({
      ...base,
      customToken: true,
      fetchImpl,
    });

    expect(result.blocked).toBe(true);
    expect(result.message).toContain("invalid metadata");
  });

  it("fails closed when merged pull request history is invalid", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(
        response(200, { object: { sha: "b".repeat(40) } }),
      )
      .mockResolvedValueOnce(response(200, { items: [] }));
    const result = await preflight({
      ...base,
      customToken: true,
      fetchImpl,
    });

    expect(result.blocked).toBe(true);
    expect(result.message).toContain("invalid pull-request history");
  });

  it("fails closed when it cannot determine whether an update PR exists", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => response(403, { message: "Forbidden" }));
    const result = await preflight({
      ...base,
      customToken: false,
      fetchImpl,
    });

    expect(result.blocked).toBe(true);
    expect(result.message).toContain("would not overwrite human conflict resolutions");
  });

  it("includes non-Error lookup failures without exposing a stack", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Promise.reject("offline"));
    const result = await preflight({
      ...base,
      customToken: false,
      fetchImpl,
    });

    expect(result.blocked).toBe(true);
    expect(result.message).toContain("offline");
  });

  it("fails closed when it cannot inspect an existing update branch", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(response(403, { message: "Forbidden" }));
    const result = await preflight({
      ...base,
      customToken: false,
      fetchImpl,
    });

    expect(result.blocked).toBe(true);
    expect(result.message).toContain("could not determine whether update branch");
    expect(result.message).toContain("orphaned or human commits");
  });

  it("fails closed when it cannot inspect merged pull request history", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(200, []))
      .mockResolvedValueOnce(
        response(200, { object: { sha: "b".repeat(40) } }),
      )
      .mockResolvedValueOnce(response(403, { message: "Forbidden" }));
    const result = await preflight({
      ...base,
      customToken: true,
      fetchImpl,
    });

    expect(result.blocked).toBe(true);
    expect(result.message).toContain("could not verify its merged pull-request history");
    expect(result.message).toContain("open a pull request manually from that branch");
  });

  it("rejects malformed successful API JSON", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("not json"));

    const result = await preflight({
      ...base,
      customToken: false,
      fetchImpl,
    });
    expect(result.blocked).toBe(true);
    expect(result.message).toContain("Unexpected token");
  });
});

describe("mocked update lifecycle", () => {
  const updateSha = "a".repeat(40);
  const humanSha = "b".repeat(40);
  const pullUrl = "https://github.test/owner/repo/pull/7";

  function scenario() {
    const remote: {
      branch: string | null;
      openPulls: { html_url: string }[];
      closedPulls: { head: { sha: string }; merged_at: string }[];
    } = { branch: null, openPulls: [], closedPulls: [] };
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      assert.ok(url instanceof URL);
      if (url.pathname.endsWith("/pulls")) {
        return response(200, url.searchParams.get("state") === "open"
          ? remote.openPulls
          : remote.closedPulls);
      }
      if (url.pathname.endsWith("/git/ref/heads/patchworks/update")) {
        return remote.branch
          ? response(200, { object: { sha: remote.branch } })
          : response(404, { message: "Not Found" });
      }
      throw new Error(`Unexpected API path: ${url.pathname}`);
    });
    const checkout = vi.fn<() => void>();
    const publish = vi.fn<(interrupt: boolean) => void>((interrupt) => {
      remote.branch = updateSha;
      if (interrupt) throw new Error("Interrupted after push");
      remote.openPulls.push({ html_url: pullUrl });
    });

    async function run({
      customToken = true,
      workflowFiles = [],
      afterCheckout = () => {},
      interrupt = false,
    }: {
      customToken?: boolean;
      workflowFiles?: string[];
      afterCheckout?: () => void;
      interrupt?: boolean;
    } = {}) {
      const context = {
        apiUrl: "https://api.github.test",
        branch: "patchworks/update",
        repository: "owner/repo",
        token: "secret",
        fetchImpl,
        customToken,
      };
      const first = await preflight(context);
      if (first.blocked || first.outputs.skip === "true") return first;
      assert.ok("branch_snapshot" in first.outputs);
      checkout();
      afterCheckout();
      const permissions = guardWorkflowChanges({ customToken, workflowFiles });
      if (permissions.blocked) throw new Error(permissions.message);
      await guardPublish({ ...context, expectedBranch: first.outputs.branch_snapshot });
      publish(interrupt);
      return first;
    }

    return { checkout, fetchImpl, publish, remote, run };
  }

  it("preserves a branch left by a push interrupted before PR creation on rerun", async () => {
    const { checkout, publish, remote, run } = scenario();
    await expect(run({ interrupt: true })).rejects.toThrow("Interrupted after push");

    const rerun = await run();

    expect(rerun.blocked).toBe(true);
    expect(rerun.message).toContain("No merged pull request");
    expect(rerun.message).toContain("open a pull request manually from that branch into the configured base branch");
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(remote.branch).toBe(updateSha);
    expect(remote.openPulls).toEqual([]);

    remote.openPulls.push({ html_url: pullUrl });

    const recovered = await run();
    expect(recovered.outputs).toMatchObject({ skip: "true", pull_request_url: pullUrl });
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("skips checkout and returns the existing PR on a successful rerun", async () => {
    const { checkout, fetchImpl, publish, run } = scenario();
    await run();
    fetchImpl.mockClear();

    const rerun = await run();

    expect(rerun.outputs).toMatchObject({ skip: "true", pull_request_url: pullUrl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["created", null, humanSha],
    ["advanced", updateSha, humanSha],
    ["deleted", updateSha, null],
  ])("blocks when a branch was %s after checkout", async (_change, initial, current) => {
    const { publish, remote, run } = scenario();
    remote.branch = initial;
    remote.closedPulls = [{ head: { sha: updateSha }, merged_at: "2026-01-01T00:00:00Z" }];

    await expect(run({ afterCheckout: () => { remote.branch = current; } }))
      .rejects.toThrow("changed after preflight");
    expect(publish).not.toHaveBeenCalled();
    expect(remote.branch).toBe(current);
  });

  it("blocks when a PR opened after checkout with the same branch SHA", async () => {
    const { publish, remote, run } = scenario();
    remote.branch = updateSha;
    remote.closedPulls = [{ head: { sha: updateSha }, merged_at: "2026-01-01T00:00:00Z" }];

    await expect(run({ afterCheckout: () => { remote.openPulls.push({ html_url: pullUrl }); } }))
      .rejects.toThrow("open Patchworks pull request appeared after preflight");
    expect(publish).not.toHaveBeenCalled();
  });

  it("blocks workflow changes with the default token before reaching the publish guard", async () => {
    const { fetchImpl, publish, run } = scenario();
    const workflowFiles = [".github/workflows/ci.yml"];
    await expect(run({ customToken: false, workflowFiles }))
      .rejects.toThrow("which GITHUB_TOKEN cannot push");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(publish).not.toHaveBeenCalled();

    await run({ customToken: true, workflowFiles });
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

describe("publish guard", () => {
  const options = {
    apiUrl: "https://api.github.test",
    branch: "patchworks/update",
    expectedBranch: "absent",
    repository: "owner/repo",
    token: "secret",
  };

  it("requires an explicit preflight branch snapshot before looking up remote state", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(guardPublish({ ...options, expectedBranch: "", fetchImpl }))
      .rejects.toThrow("valid preflight branch snapshot");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("workflow permission guard", () => {
  it("blocks workflow changes made with GITHUB_TOKEN", () => {
    const result = guardWorkflowChanges({
      customToken: false,
      workflowFiles: [".github/workflows/release.yml"],
    });
    expect(result.blocked).toBe(true);
    expect(result.message).toContain("Workflows write access");
    expect(result.message).toContain(".github/workflows/release.yml");
  });

  it("allows workflow changes when the caller supplied a custom token", () => {
    expect(
      guardWorkflowChanges({
        customToken: true,
        workflowFiles: [".github/workflows/release.yml"],
      }).blocked,
    ).toBe(false);
  });

  it("allows an empty workflow list and safely displays unusual paths", () => {
    expect(
      guardWorkflowChanges({ customToken: false, workflowFiles: [] }),
    ).toEqual({ blocked: false });

    const result = guardWorkflowChanges({
      customToken: false,
      workflowFiles: [".github/workflows/`release`.yml"],
    });
    expect(result.message).toContain(
      ".github/workflows/\\`release\\`.yml",
    );
  });
});

describe("CLI package resolution and execution", () => {
  it("uses the exact package version checked into the action ref", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    const manifestDirectory = join(directory, "packages", "patchworks");
    mkdirSync(manifestDirectory, { recursive: true });
    writeFileSync(
      join(manifestDirectory, "package.json"),
      JSON.stringify({ name: "patchworks", version: "1.2.3" }),
    );
    expect(resolvePackageSpec(directory, "")).toBe("patchworks@1.2.3");
  });

  it("accepts an explicit safe package spec without reading a manifest", () => {
    expect(resolvePackageSpec("/does-not-exist", "patchworks@2.0.0-rc.1")).toBe(
      "patchworks@2.0.0-rc.1",
    );
  });

  it("rejects package specs that could be interpreted as npm options", () => {
    expect(() => resolvePackageSpec("/unused", "--package=evil")).toThrow(
      "single safe npm package spec",
    );
    expect(() => resolvePackageSpec("/unused", "patchworks@1\n--evil")).toThrow(
      "single safe npm package spec",
    );
    expect(() =>
      resolvePackageSpec("/unused", `patchworks@1${String.fromCodePoint(127)}`),
    ).toThrow("single safe npm package spec");
    expect(() => resolvePackageSpec("/unused", "a".repeat(2_049))).toThrow(
      "single safe npm package spec",
    );
  });

  it.each([
    [{ name: "not-patchworks", version: "1.2.3" }, "Invalid Patchworks package manifest"],
    [{ name: "patchworks", version: 123 }, "Invalid Patchworks package manifest"],
    [{ name: "patchworks", version: "v1" }, "Invalid Patchworks package version"],
  ])("rejects an invalid checked-in package manifest", (manifest, message) => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    const manifestDirectory = join(directory, "packages", "patchworks");
    mkdirSync(manifestDirectory, { recursive: true });
    writeFileSync(join(manifestDirectory, "package.json"), JSON.stringify(manifest));

    expect(() => resolvePackageSpec(directory, "")).toThrow(message);
  });

  it("surfaces a malformed checked-in package manifest", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    const manifestDirectory = join(directory, "packages", "patchworks");
    mkdirSync(manifestDirectory, { recursive: true });
    writeFileSync(join(manifestDirectory, "package.json"), "not json");

    expect(() => resolvePackageSpec(directory, "")).toThrow(
      /JSON|Unexpected token/,
    );
  });

  it("passes package specs and tokens as process arguments and environment only", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    writeConfig(directory, "https://github.com/owner/template.git");
    const githubOutput = join(directory, "output.txt");
    const { spawn, updateCall } = mockSpawn();
    runUpdate({
      actionPath: "/unused",
      githubOutput,
      packageSpec: "https://pkg.pr.new/o/r@abc?token=$NOT_SHELL",
      spawn,
      token: "token-value",
      workspace: directory,
    });

    const { command, args, cwd, env } = updateCall();
    expect(command).toBe("npm");
    expect(args).toContain(
      "--package=https://pkg.pr.new/o/r@abc?token=$NOT_SHELL",
    );
    expect(args).toContain("--registry=https://registry.npmjs.org/");
    expect(env.GIT_CONFIG_VALUE_0).toContain("basic ");
    expect(env.npm_config_registry).toBe(
      "https://registry.npmjs.org/",
    );
    expect(cwd).not.toBe(directory);
    expect(cwd).toMatch(/patchworks-action-/);
    expect(env.GITHUB_WORKSPACE).toBe(directory);
    expect(JSON.stringify(args)).not.toContain("token-value");
  });

  it("preserves existing Git config entries when adding authentication", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    writeConfig(directory, "https://github.com/owner/template.git");
    const { spawn, updateCall } = mockSpawn();
    const previous = process.env.GIT_CONFIG_COUNT;
    process.env.GIT_CONFIG_COUNT = "2";

    try {
      runUpdate({
        actionPath: "/unused",
        githubOutput: join(directory, "output.txt"),
        packageSpec: "patchworks@1.2.3",
        spawn,
        token: "secret",
        workspace: directory,
      });
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_COUNT;
      else process.env.GIT_CONFIG_COUNT = previous;
    }

    const { env } = updateCall();
    expect(env.GIT_CONFIG_COUNT).toBe("3");
    expect(env.GIT_CONFIG_KEY_2).toBe(
      "http.https://github.com/.extraheader",
    );
  });

  it("falls back to the first Git config slot for an invalid inherited count", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    writeConfig(directory, "https://github.com/owner/template.git");
    const { spawn, updateCall } = mockSpawn();
    const previous = process.env.GIT_CONFIG_COUNT;
    process.env.GIT_CONFIG_COUNT = "invalid";

    try {
      runUpdate({
        actionPath: "/unused",
        githubOutput: join(directory, "output.txt"),
        packageSpec: "patchworks@1.2.3",
        spawn,
        token: "secret",
        workspace: directory,
      });
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_COUNT;
      else process.env.GIT_CONFIG_COUNT = previous;
    }

    const { env } = updateCall();
    expect(env.GIT_CONFIG_COUNT).toBe("1");
    expect(env.GIT_CONFIG_KEY_0).toBe(
      "http.https://github.com/.extraheader",
    );
  });

  it("scopes HTTPS authentication to github.server_url", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    writeConfig(
      directory,
      "https://github.enterprise.test/owner/template.git",
    );
    const { spawn, updateCall } = mockSpawn();
    runUpdate({
      actionPath: "/unused",
      githubOutput: join(directory, "output.txt"),
      packageSpec: "patchworks@1.2.3",
      serverUrl: "https://github.enterprise.test",
      spawn,
      token: "enterprise-token",
      workspace: directory,
    });

    const { env } = updateCall();
    expect(env.GIT_CONFIG_COUNT).toBe("1");
    expect(env.GIT_CONFIG_KEY_0).toBe(
      "http.https://github.enterprise.test/.extraheader",
    );
    expect(env.GIT_CONFIG_VALUE_0).toContain("basic ");
  });

  it.each([
    [
      "git@github.enterprise.test:owner/template.git",
      "git@github.enterprise.test:",
    ],
    [
      "ssh://git@github.enterprise.test/owner/template.git",
      "ssh://git@github.enterprise.test/",
    ],
  ])("rewrites same-host SSH template transport %s to authenticated HTTPS", (repository, rewriteFrom) => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    writeConfig(directory, repository);
    const { spawn, updateCall } = mockSpawn();
    runUpdate({
      actionPath: "/unused",
      githubOutput: join(directory, "output.txt"),
      packageSpec: "patchworks@1.2.3",
      serverUrl: "https://github.enterprise.test",
      spawn,
      token: "enterprise-token",
      workspace: directory,
    });

    const { env } = updateCall();
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_0).toBe(
      "http.https://github.enterprise.test/.extraheader",
    );
    expect(env.GIT_CONFIG_KEY_1).toBe(
      "url.https://github.enterprise.test/.insteadOf",
    );
    expect(env.GIT_CONFIG_VALUE_1).toBe(rewriteFrom);
  });

  it.each([
    "https://github.enterprise.test.evil.example/owner/template.git",
    "git@evil.example:owner/template.git",
    "ssh://git@evil.example/owner/template.git",
  ])("never exposes the token to a template on another host: %s", (repository) => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    writeConfig(directory, repository);
    const { spawn, updateCall } = mockSpawn();
    const previousGithubToken = process.env.GITHUB_TOKEN;
    const previousPatchworksToken = process.env.PATCHWORKS_TOKEN;
    process.env.GITHUB_TOKEN = "must-not-leak";
    process.env.PATCHWORKS_TOKEN = "must-not-leak";
    try {
      runUpdate({
        actionPath: "/unused",
        githubOutput: join(directory, "output.txt"),
        packageSpec: "patchworks@1.2.3",
        serverUrl: "https://github.enterprise.test",
        spawn,
        token: "must-not-leak",
        workspace: directory,
      });
    } finally {
      if (previousGithubToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previousGithubToken;
      if (previousPatchworksToken === undefined) delete process.env.PATCHWORKS_TOKEN;
      else process.env.PATCHWORKS_TOKEN = previousPatchworksToken;
    }

    const { env } = updateCall();
    expect(JSON.stringify(env)).not.toContain("must-not-leak");
  });

  it("runs without Git authentication and returns report metadata", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    const githubOutput = join(directory, "output.txt");
    const { spawn, updateCall } = mockSpawn();
    const result = runUpdate({
      actionPath: "/unused",
      githubOutput,
      packageSpec: "patchworks@1.2.3",
      spawn,
      token: "",
      workspace: directory,
    });

    expect(result.resolvedPackage).toBe("patchworks@1.2.3");
    expect(result.reportPath).toMatch(/patchworks-action-.*report\.json$/);
    expect(readFileSync(githubOutput, "utf8")).toContain(
      `report_path<<`,
    );
    expect(updateCall().env.npm_config_registry).toBe(
      "https://registry.npmjs.org/",
    );
  });

  it("surfaces package-runner process errors", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    const failure = new Error("npm unavailable");

    expect(() =>
      runUpdate({
        actionPath: "/unused",
        githubOutput: join(directory, "output.txt"),
        packageSpec: "patchworks@1.2.3",
        spawn: mockSpawn({ error: failure, status: null }).spawn,
        token: "",
        workspace: directory,
      }),
    ).toThrow(failure);
  });

  it.each([
    [2, "2"],
    [null, "unknown"],
  ])("reports unsuccessful package-runner status %s", (status, label) => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));

    expect(() =>
      runUpdate({
        actionPath: "/unused",
        githubOutput: join(directory, "output.txt"),
        packageSpec: "patchworks@1.2.3",
        spawn: mockSpawn({ status }).spawn,
        token: "",
        workspace: directory,
      }),
    ).toThrow(`Patchworks CLI exited with status ${label}`);
  });
});

describe("action metadata", () => {
  it("classifies the effective token and passes the GitHub server host", () => {
    const action = readFileSync(new URL("../action.yml", import.meta.url), "utf8");
    const tokenClassification =
      "${{ (inputs.token || env.GITHUB_TOKEN || github.token) != github.token }}";

    expect(action.split(tokenClassification)).toHaveLength(3);
    expect(action).toContain(
      "PATCHWORKS_SERVER_URL: ${{ github.server_url }}",
    );
    expect(action).not.toContain("inputs.token != '' ||");
  });

  it("checks for an existing PR before checkout and rechecks immediately before the pinned writer", () => {
    const action = readFileSync(new URL("../action.yml", import.meta.url), "utf8");
    const steps = action.split(/(?=^    - name:)/m);
    const preflightIndex = steps.findIndex((step) => step.includes('entrypoint.mjs" preflight'));
    const checkoutIndex = steps.findIndex((step) => step.includes("uses: actions/checkout@"));
    const workflowsIndex = steps.findIndex((step) => step.includes('entrypoint.mjs" guard-workflows'));
    const publishGuardIndex = steps.findIndex((step) => step.includes('entrypoint.mjs" guard-publish'));
    const writerIndex = steps.findIndex((step) => step.includes("uses: peter-evans/create-pull-request@"));

    expect(preflightIndex).toBeGreaterThan(0);
    expect(checkoutIndex).toBeGreaterThan(preflightIndex);
    expect(workflowsIndex).toBeGreaterThan(checkoutIndex);
    expect(publishGuardIndex).toBeGreaterThan(workflowsIndex);
    expect(writerIndex).toBe(publishGuardIndex + 1);
    const publishGuard = steps[publishGuardIndex];
    const writer = steps[writerIndex];
    assert.ok(publishGuard && writer);
    const writerCondition = writer.match(/^      if: .*$/m);
    assert.ok(writerCondition);
    expect(publishGuard).toContain(
      "PATCHWORKS_EXPECTED_BRANCH: ${{ steps.preflight.outputs.branch_snapshot }}",
    );
    expect(publishGuard).toContain(writerCondition[0]);
    expect(writer).toContain(
      "uses: peter-evans/create-pull-request@5f6978faf089d4d20b00c7766989d076bb2fc7f1",
    );
  });
});

describe("git status parsing", () => {
  it("parses rename and copy records, de-duplicates paths, and sorts output", () => {
    const { spawn, calls } = mockSpawn({
      stdout:
        "R  new.txt\0old.txt\0C  copied.txt\0source.txt\0?? z.txt\0?? old.txt\0",
    });

    expect(readChangedPaths("/workspace", spawn)).toEqual([
      "copied.txt",
      "new.txt",
      "old.txt",
      "source.txt",
      "z.txt",
    ]);
    expect(calls).toHaveBeenCalledWith(
      "git",
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      { cwd: "/workspace", encoding: "utf8" },
    );
  });

  it.each(["??x\0", "A file.txt\0"])(
    "rejects malformed porcelain output %j",
    (stdout) => {
      expect(() =>
        readChangedPaths("/workspace", mockSpawn({ stdout }).spawn),
      ).toThrow("Unable to parse git status output safely");
    },
  );

  it("rejects a rename record without its source path", () => {
    expect(() =>
      readChangedPaths("/workspace", mockSpawn({ stdout: "R  new.txt\0" }).spawn),
    ).toThrow("rename or copy without a source path");
  });

  it("surfaces git process errors and unsuccessful statuses", () => {
    const failure = new Error("git missing");
    expect(() =>
      readChangedPaths("/workspace", mockSpawn({ error: failure, status: null }).spawn),
    ).toThrow(failure);
    expect(() =>
      readChangedPaths("/workspace", mockSpawn({ status: 128 }).spawn),
    ).toThrow("git status failed with status 128");
    expect(() =>
      readChangedPaths("/workspace", mockSpawn({ status: null }).spawn),
    ).toThrow("git status failed with status unknown");
  });

  it("treats missing successful stdout as a clean worktree", () => {
    expect(
      readChangedPaths("/workspace", mockSpawn({ stdout: null }).spawn),
    ).toEqual([]);
  });
});

describe("report collection", () => {
  it("derives rejects and workflow changes from the real worktree", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    const reportPath = join(directory, "report.json");
    writeFileSync(
      reportPath,
      JSON.stringify({
        commitMessage: "Patchworks update",
        currentCommit: "a".repeat(40),
        hadConflicts: true,
        hasChanges: true,
        nextCommit: "b".repeat(40),
        prBody: "## Rejects\n\n- None\n\n## Metadata\n\nDetails",
        prTitle: "Update template",
        rejectFiles: [".patchworks-rejects/bbbbbbb.patch"],
        status: "conflicts",
      }),
    );
    const { spawn } = mockSpawn({
      stdout:
        " M .github/workflows/ci.yml\0?? .patchworks-rejects/bbbbbbb.patch\0?? conflict.txt.rej\0?? odd\\nname.txt\0",
    });

    const result = collectReport({ reportPath, spawn, workspace: directory });

    expect(result.outputs).toMatchObject({
      has_rejects: "true",
      had_conflicts: "true",
      reject_files_json:
        '[".patchworks-rejects/bbbbbbb.patch","conflict.txt.rej"]',
      status: "conflicts",
      workflow_changes: "true",
      workflow_files_json: '[".github/workflows/ci.yml"]',
    });
    expect(result.outputs.engine_status).toBe("conflicts");
    expect(result.outputs.pr_body).toContain(
      "- `.patchworks-rejects/bbbbbbb.patch`",
    );
    expect(result.outputs.pr_body).toContain("- `conflict.txt.rej`");
    expect(result.outputs.pr_body).not.toContain("- None");
    expect(result.outputs.pr_body).toContain("## Metadata");
    expect(result.summary).toContain("Reject artifacts: 2");
    expect(result.summary).toContain(".patchworks-rejects/<commit>/");
  });

  it("honors engine conflict state when an artifact is absent from git status", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    const reportPath = join(directory, "report.json");
    writeFileSync(
      reportPath,
      JSON.stringify({
        commitMessage: "Patchworks update",
        hadConflicts: true,
        hasChanges: true,
        prBody: "## Rejects\n\n- None",
        prTitle: "Update template",
        rejectFiles: [".patchworks-rejects/commit.patch"],
        status: "conflicts",
      }),
    );

    const result = collectReport({
      reportPath,
      spawn: mockSpawn({ stdout: " M .patchworks.json\0" }).spawn,
      workspace: directory,
    });

    expect(result.outputs).toMatchObject({
      engine_status: "conflicts",
      had_conflicts: "true",
      has_changes: "true",
      has_rejects: "true",
      reject_files_json: '[".patchworks-rejects/commit.patch"]',
      status: "conflicts",
    });
    expect(result.outputs.pr_body).toContain(
      "- `.patchworks-rejects/commit.patch`",
    );
  });

  it("does not downgrade an engine conflict when no artifact path is available", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    const reportPath = join(directory, "report.json");
    writeFileSync(
      reportPath,
      JSON.stringify({
        commitMessage: "Patchworks update",
        hadConflicts: true,
        hasChanges: true,
        prBody: "## Rejects\n\n- None",
        prTitle: "Update template",
        rejectFiles: [],
        status: "conflicts",
      }),
    );

    const result = collectReport({
      reportPath,
      spawn: mockSpawn({ stdout: " M .patchworks.json\0" }).spawn,
      workspace: directory,
    });

    expect(result.outputs).toMatchObject({
      engine_status: "conflicts",
      had_conflicts: "true",
      has_rejects: "false",
      status: "conflicts",
    });
    expect(result.outputs.pr_body).toContain(
      "Conflicts reported; no reject artifact paths were available.",
    );
    expect(result.outputs.pr_body).not.toContain("- None");
    expect(result.summary).toContain("Patchworks reported conflicts");
  });

  it("uses a stable up-to-date status when the worktree is clean", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    const reportPath = join(directory, "report.json");
    writeFileSync(
      reportPath,
      JSON.stringify({
        hadConflicts: false,
        hasChanges: false,
        status: "up-to-date",
      }),
    );
    const result = collectReport({
      reportPath,
      spawn: mockSpawn().spawn,
      workspace: directory,
    });
    expect(result.outputs.has_changes).toBe("false");
    expect(result.outputs.had_conflicts).toBe("false");
    expect(result.outputs.status).toBe("up-to-date");
  });

  it("rejects missing, malformed, and non-object reports", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    expect(() =>
      collectReport({
        reportPath: join(directory, "missing.json"),
        spawn: () => {
          throw new Error("Unexpected git status for a missing report");
        },
        workspace: directory,
      }),
    ).toThrow("did not produce a valid report");

    for (const [name, contents, message] of [
      ["malformed.json", "not json", "did not produce a valid report"],
      ["null.json", "null", "must be a JSON object"],
      ["array.json", "[]", "must be a JSON object"],
      ["string.json", '"report"', "must be a JSON object"],
    ] as const) {
      const reportPath = join(directory, name);
      writeFileSync(reportPath, contents);
      expect(() =>
        collectReport({
          reportPath,
          spawn: mockSpawn().spawn,
          workspace: directory,
        }),
      ).toThrow(message);
    }
  });

  it("requires commit and pull request metadata when changes exist", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    const reportPath = join(directory, "report.json");
    writeFileSync(reportPath, JSON.stringify({ hasChanges: true }));
    expect(() =>
      collectReport({
        reportPath,
        spawn: mockSpawn().spawn,
        workspace: directory,
      }),
    ).toThrow("missing commitMessage");

    writeFileSync(
      reportPath,
      JSON.stringify({ commitMessage: "Update", hasChanges: true, prTitle: " " }),
    );
    expect(() =>
      collectReport({
        reportPath,
        spawn: mockSpawn().spawn,
        workspace: directory,
      }),
    ).toThrow("missing prTitle");
  });

  it("accepts snake-case reports and ignores invalid reported reject entries", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    const reportPath = join(directory, "report.json");
    writeFileSync(
      reportPath,
      JSON.stringify({
        commit_message: "Update parent",
        current_commit: 123,
        had_conflicts: false,
        has_changes: true,
        next_commit: null,
        pr_body: "Parent update details",
        pr_title: "Update parent",
        reject_files: [42, "notes.txt", ".patchworks-rejects/kept.patch"],
        status: "updates-ready",
      }),
    );

    const result = collectReport({
      reportPath,
      spawn: mockSpawn().spawn,
      workspace: directory,
    });
    expect(result.outputs).toMatchObject({
      commit_message: "Update parent",
      current_commit: "123",
      has_rejects: "true",
      next_commit: "",
      pr_title: "Update parent",
      reject_files_json: '[".patchworks-rejects/kept.patch"]',
      status: "conflicts",
    });
    expect(result.outputs.pr_body).toContain("Parent update details");
    expect(result.outputs.pr_body).toContain("## Rejects");
  });

  it("derives updates-ready status and recognizes only workflow YAML files", () => {
    const directory = mkdtempSync(join(tmpdir(), "patchworks-action-test-"));
    const reportPath = join(directory, "report.json");
    writeFileSync(
      reportPath,
      JSON.stringify({
        commitMessage: "Update parent",
        prBody: 42,
        prTitle: "Update parent",
        rejectFiles: {},
      }),
    );

    const result = collectReport({
      reportPath,
      spawn: mockSpawn({
        stdout:
          " M regular.txt\0 M .github/workflows/CI.YAML\0 M .github/workflows/readme.md\0 M other/workflow.yml\0",
      }).spawn,
      workspace: directory,
    });
    expect(result.outputs).toMatchObject({
      engine_status: "",
      has_changes: "true",
      has_rejects: "false",
      pr_body: "## Rejects\n\n- None",
      status: "updates-ready",
      workflow_changes: "true",
      workflow_files_json: '[".github/workflows/CI.YAML"]',
    });
  });
});

describe("workflow file parsing", () => {
  it("parses only string entries and defaults empty input", () => {
    expect(parseWorkflowFiles("")).toEqual([]);
    expect(
      parseWorkflowFiles(
        JSON.stringify([".github/workflows/ci.yml", 42, null, {}]),
      ),
    ).toEqual([".github/workflows/ci.yml"]);
    expect(parseWorkflowFiles(JSON.stringify({ file: "ci.yml" }))).toEqual([]);
  });

  it("rejects malformed JSON", () => {
    expect(() => parseWorkflowFiles("not json")).toThrow(
      /JSON|Unexpected token/,
    );
  });
});
