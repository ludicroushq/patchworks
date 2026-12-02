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

vi.mock("../../src/update/index.js", () => ({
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

    expect(mockedUpdate).toHaveBeenCalledTimes(1);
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

    expect(mockedUpdate).toHaveBeenCalledTimes(1);
    expect(mockedUpdate.mock.lastCall?.[0]?.rebase).toBe(true);
    expect(writeFile).toHaveBeenCalledWith(
      "output.json",
      JSON.stringify(updateResult, null, 2),
      "utf8",
    );
  });
});
