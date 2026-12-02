import { run } from "@drizzle-team/brocli";
import { promises as fs } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { updateCommand } from "../../src/commands/update.js";
import { runPatchworksUpdate } from "../../src/update/index.js";
import type { PatchworksResult } from "../../src/update/index.js";

const updateResult: PatchworksResult = {
  status: "up-to-date",
  hasChanges: false,
  hadConflicts: false,
  rebased: false,
  workflowChanges: false,
  changedFiles: [],
  stagedFiles: [],
  commitMessage: "",
  prTitle: "",
  prBody: "",
  rejectFiles: [],
  currentCommit: "a".repeat(40),
  nextCommit: "a".repeat(40),
  warnings: [],
};

vi.mock(import("../../src/update/index.js"), () => ({
  runPatchworksUpdate: vi.fn<typeof runPatchworksUpdate>(),
}));

const mockedUpdate = vi.mocked(runPatchworksUpdate);

describe("update command", () => {
  beforeEach(() => {
    mockedUpdate.mockResolvedValue(updateResult);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("runs a normal update without writing a report", async () => {
    vi.stubEnv("GITHUB_WORKSPACE", undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const writeFile = vi.spyOn(fs, "writeFile").mockResolvedValue();
    mockedUpdate.mockImplementationOnce(async (options) => {
      options?.onProgress?.("Fetching template history...");
      options?.onProgress?.("Repository already matches the latest template commit.");
      return updateResult;
    });
    await run([updateCommand], { argSource: ["node", "patchworks", "update"] });

    expect(mockedUpdate).toHaveBeenCalledOnce();
    expect(mockedUpdate.mock.lastCall?.[0]?.rebase).toBe(false);
    expect(mockedUpdate.mock.lastCall?.[0]?.workspace).toBe(process.cwd());
    expect(writeFile).not.toHaveBeenCalled();
    expect(log.mock.calls.slice(0, 2)).toEqual([
      ["Fetching template history..."],
      ["Repository already matches the latest template commit."],
    ]);
    expect(log).toHaveBeenCalledTimes(3);
    expect(stripVTControlCharacters(String(log.mock.lastCall?.[0]))).toBe(
      "No template updates to apply.",
    );
  });

  it.each(["/runner/work/repository", ""])("forwards GITHUB_WORKSPACE %j", async (workspace) => {
    vi.stubEnv("GITHUB_WORKSPACE", workspace);
    vi.spyOn(console, "log").mockImplementation(() => {});

    await run([updateCommand], { argSource: ["node", "patchworks", "update"] });

    expect(mockedUpdate.mock.lastCall?.[0]?.workspace).toBe(workspace);
  });

  it("forwards --rebase and writes the complete JSON report", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const writeFile = vi.spyOn(fs, "writeFile").mockResolvedValue();
    await run([updateCommand], {
      argSource: ["node", "patchworks", "update", "--report", "output.json", "--rebase"],
    });

    expect(mockedUpdate).toHaveBeenCalledOnce();
    expect(mockedUpdate.mock.lastCall?.[0]?.rebase).toBe(true);
    expect(writeFile).toHaveBeenCalledWith(
      "output.json",
      JSON.stringify(updateResult, null, 2),
      "utf8",
    );
  });

  it("prints the staged gitlink review instructions for a prepared update", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    mockedUpdate.mockResolvedValueOnce({
      ...updateResult,
      status: "updated",
      hasChanges: true,
      stagedFiles: ["vendor/example"],
      nextCommit: "b".repeat(40),
    });

    await run([updateCommand], { argSource: ["node", "patchworks", "update"] });

    expect(log.mock.calls.map(([line]) => stripVTControlCharacters(String(line)))).toEqual([
      "Prepared Patchworks update aaaaaaa -> bbbbbbb",
      "Changes are in your working tree. Validate and commit them when ready.",
      "Gitlink changes remain staged and require git diff --cached review:\nvendor/example",
    ]);
  });

  it("prints the reject artifact paths for a conflicted update", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const nextCommit = "b".repeat(40);
    const rejectFile = `.patchworks-rejects/${nextCommit}/files/sample.txt.rej`;
    mockedUpdate.mockResolvedValueOnce({
      ...updateResult,
      status: "conflicts",
      hasChanges: true,
      hadConflicts: true,
      nextCommit,
      rejectFiles: [rejectFile],
    });

    await run([updateCommand], { argSource: ["node", "patchworks", "update"] });

    expect(log.mock.calls.map(([line]) => stripVTControlCharacters(String(line)))).toEqual([
      "Prepared Patchworks update aaaaaaa -> bbbbbbb with conflicts",
      `Resolve and remove every reject artifact before committing:\n${rejectFile}`,
    ]);
  });

  it("returns a failing exit code and preserves the update diagnostic", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const previousExitCode = process.exitCode;
    mockedUpdate.mockRejectedValueOnce(new Error("Working tree is not clean."));

    try {
      await run([updateCommand], { argSource: ["node", "patchworks", "update"] });

      expect(process.exitCode).toBe(1);
      expect(errorLog.mock.calls.map(([line]) => stripVTControlCharacters(String(line)))).toEqual([
        "Patchworks update failed:",
        "Working tree is not clean.",
      ]);
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});
