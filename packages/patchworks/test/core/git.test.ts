import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitRunner, formatGitCommand } from "../../src/core/git.js";
import { runGit } from "../../src/create/git.js";
import { commitAll, initializeGitRepository } from "../update/helpers.js";

describe("Git process runner", () => {
  let repository: string;

  beforeEach(async () => {
    repository = await mkdtemp(path.join(tmpdir(), "patchworks-git-runner-"));
    await initializeGitRepository(repository);
    await writeFile(path.join(repository, "file with spaces.txt"), "café  \n");
    await commitAll(repository, "initial");
  });

  afterEach(async () => {
    await rm(repository, { recursive: true, force: true });
  });

  it("runs Git without a shell and accepts standard input", async () => {
    const runner = createGitRunner(repository);
    const root = await runner(["rev-parse", "--show-toplevel"]);
    expect(await realpath(root.stdout.trim())).toBe(await realpath(repository));

    const object = await runner(["hash-object", "--stdin"], {
      input: "from stdin\n",
    });
    expect(object.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
  });

  it("returns allowed failures and throws useful errors otherwise", async () => {
    const runner = createGitRunner(repository);
    const allowed = await runner(["rev-parse", "not-a-ref"], {
      allowFailure: true,
    });
    expect(allowed.code).not.toBe(0);
    expect(allowed.stderr).toContain("unknown revision");

    await expect(runner(["rev-parse", "not-a-ref"])).rejects.toThrow(
      "git rev-parse not-a-ref failed with exit code",
    );
  });

  it("preserves an update's output and trims trailing whitespace for create", async () => {
    const args = ["show", "HEAD:file with spaces.txt"];
    const runner = createGitRunner(repository);
    await expect(runner(args)).resolves.toEqual({ stdout: "café  \n", stderr: "", code: 0 });
    await expect(runGit(args, { cwd: repository })).resolves.toBe("café");
  });

  it("caps collected output by bytes", async () => {
    const runner = createGitRunner(repository);
    await expect(
      runner(["show", "HEAD:file with spaces.txt"], { maxOutputBytes: 7 }),
    ).rejects.toThrow("produced more than 7 bytes");
  });

  it("returns bounded patch bytes without decoding them as UTF-8", async () => {
    const bytes = Buffer.from("caf\xe9\n", "latin1");
    await writeFile(path.join(repository, "note.txt"), bytes);
    await commitAll(repository, "add Latin-1 text");
    const runner = createGitRunner(repository);
    const args = ["show", "HEAD:note.txt"];
    const result = await runner(args, { output: "buffer", maxOutputBytes: bytes.length });
    expect(result.stdoutBytes).toEqual(bytes);
    await expect(
      runner(args, { output: "buffer", maxOutputBytes: bytes.length - 1 }),
    ).rejects.toThrow("produced more than 4 bytes");
  });

  it("does not strip leading BOMs or reject literal replacement characters in paths", async () => {
    const name = "\ufeff\ufffd.txt";
    await writeFile(path.join(repository, name), "example");
    const runner = createGitRunner(repository);
    const result = await runner(["ls-files", "--others", "-z"], { output: "paths" });
    expect(result.stdout).toBe(`${name}\0`);
  });

  it("preserves the Git diagnostic if the process exits before consuming stdin", async () => {
    const runner = createGitRunner(repository);
    await expect(
      runner(["not-a-patchworks-git-command"], { input: "x".repeat(1024 * 1024) }),
    ).rejects.toThrow("'not-a-patchworks-git-command' is not a git command");
  });

  it("quotes display-only command arguments", () => {
    expect(formatGitCommand(["show", "file with spaces.txt"])).toBe(
      'git show "file with spaces.txt"',
    );
    expect(formatGitCommand(["status", "--short"])).toBe("git status --short");
  });
});
