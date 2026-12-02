import { access, mkdir, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGitRunner } from "../../src/core/git.js";
import type { GitRunner } from "../../src/core/git.js";
import { parsePatchworksConfig } from "../../src/update/config.js";
import { runPatchworksUpdate } from "../../src/update/index.js";
import { commitAll, createBasicRepositories, git, writePatchworksConfig } from "./helpers.js";
import type { TestRepository } from "./helpers.js";

const roots = new Set<string>();

async function fixture(): Promise<TestRepository> {
  const value = await createBasicRepositories();
  roots.add(value.root);
  return value;
}

afterEach(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })));
  roots.clear();
});

describe("configuration validation", () => {
  it("rejects malformed and non-object JSON", () => {
    expect(() => parsePatchworksConfig("{oops")).toThrow("valid JSON");
    expect(() => parsePatchworksConfig("[]")).toThrow("JSON object");
  });

  it("requires a full object ID and repository", () => {
    expect(() =>
      parsePatchworksConfig(JSON.stringify({ template: { repository: "owner/repo" } })),
    ).toThrow("full 40- or 64-character Git object ID");
    expect(() =>
      parsePatchworksConfig(JSON.stringify({ commit: "a".repeat(40), template: {} })),
    ).toThrow("Missing template.repository");
  });

  it("rejects embedded credentials and invalid optional values", () => {
    expect(() =>
      parsePatchworksConfig(
        JSON.stringify({
          commit: "a".repeat(40),
          template: {
            repository: "https://token@example.com/owner/repo.git",
          },
        }),
      ),
    ).toThrow("must not contain credentials");
    expect(() =>
      parsePatchworksConfig(
        JSON.stringify({
          commit: "a".repeat(40),
          template: { repository: "owner/repo", branch: 42 },
        }),
      ),
    ).toThrow("template.branch");
    expect(() =>
      parsePatchworksConfig(
        JSON.stringify({
          commit: "a".repeat(40),
          version: 1,
          template: { repository: "owner/repo" },
        }),
      ),
    ).toThrow("version must be a string");
  });

  it("reports a missing config from a valid Git repository", async () => {
    const repositories = await fixture();
    await rm(path.join(repositories.project, ".patchworks.json"));
    await git(repositories.project, "add", "-u");
    await git(repositories.project, "commit", "-m", "remove config");

    await expect(runPatchworksUpdate({ workspace: repositories.project })).rejects.toThrow(
      ".patchworks.json not found",
    );
  });

  it("does not follow a symlinked config outside the repository", async () => {
    const repositories = await fixture();
    const outside = path.join(repositories.root, "outside.json");
    await writeFile(
      outside,
      JSON.stringify({
        commit: repositories.firstCommit,
        template: { repository: repositories.template, branch: "main" },
      }),
    );
    await rm(path.join(repositories.project, ".patchworks.json"));
    await symlink("../outside.json", path.join(repositories.project, ".patchworks.json"));
    await commitAll(repositories.project, "replace config with symlink");

    await expect(runPatchworksUpdate({ workspace: repositories.project })).rejects.toThrow(
      "symbolic links are not allowed",
    );
  });
});

describe("update preconditions", () => {
  it("rejects dirty worktrees with a useful file list", async () => {
    const repositories = await fixture();
    await writeFile(path.join(repositories.project, "dirty.txt"), "dirty\n");

    await expect(runPatchworksUpdate({ workspace: repositories.project })).rejects.toThrow(
      "dirty.txt",
    );
  });

  it("rejects invalid branch names before fetching", async () => {
    const repositories = await fixture();
    await writePatchworksConfig(
      repositories.project,
      repositories.template,
      repositories.firstCommit,
      "-upload-pack=oops",
    );
    await commitAll(repositories.project, "invalid branch fixture");

    await expect(runPatchworksUpdate({ workspace: repositories.project })).rejects.toThrow(
      "Invalid template branch",
    );
  });

  it("returns a fully populated up-to-date result", async () => {
    const repositories = await fixture();
    const result = await runPatchworksUpdate({ workspace: repositories.project });
    expect(result).toEqual({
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
      currentCommit: repositories.firstCommit,
      nextCommit: repositories.firstCommit,
      warnings: [],
    });
  });

  it("prevents concurrent runs with a repository-local lock", async () => {
    const repositories = await fixture();
    await writeFile(
      path.join(repositories.project, ".git", "patchworks.lock"),
      `${JSON.stringify({ token: "other", pid: 123, startedAt: new Date().toISOString() })}\n`,
    );

    await expect(runPatchworksUpdate({ workspace: repositories.project })).rejects.toThrow(
      "Another Patchworks update appears to be running",
    );
  });

  it("recovers a stale lock and resolves the repository root from a subdirectory", async () => {
    const repositories = await fixture();
    const lock = path.join(repositories.project, ".git", "patchworks.lock");
    await writeFile(lock, "stale\n");
    const staleTime = new Date(Date.now() - 25 * 60 * 60 * 1_000);
    await utimes(lock, staleTime, staleTime);
    const subdirectory = path.join(repositories.project, "nested");
    await mkdir(subdirectory);

    const result = await runPatchworksUpdate({ workspace: subdirectory });
    expect(result.status).toBe("up-to-date");
    await expect(access(lock)).rejects.toThrow("ENOENT");
  });

  it("reports fetch failures without persisting a remote or mutation", async () => {
    const repositories = await fixture();
    await writePatchworksConfig(
      repositories.project,
      path.join(repositories.root, "missing-template"),
      repositories.firstCommit,
    );
    await commitAll(repositories.project, "missing repository fixture");

    await expect(runPatchworksUpdate({ workspace: repositories.project })).rejects.toThrow(
      "Unable to fetch template branch",
    );
    expect(await git(repositories.project, "remote")).toBe("");
    expect(await git(repositories.project, "status", "--porcelain")).toBe("");
  });
});

describe("history and transactional safety", () => {
  it("rolls back a prepared patch and preserves unrelated work created during the run", async () => {
    const { project, template } = await fixture();
    const configPath = path.join(project, ".patchworks.json");
    const originalConfig = await readFile(configPath);
    await writeFile(path.join(project, ".gitignore"), "*.local\n");
    await commitAll(project, "ignore local files");
    await writeFile(path.join(template, "hello.txt"), "version two\n");
    await mkdir(path.join(template, "added"));
    await writeFile(path.join(template, "added", "new[1].txt"), "generated\n");
    const nextCommit = await commitAll(template, "update tracked and new paths");

    const realGit = createGitRunner(project);
    const failure = new Error("injected result collection failure");
    const observed: { commit?: string; tracked?: string; added?: string } = {};
    const gitRunner: GitRunner = async (args, options) => {
      if (args[0] === "diff" && args.includes("HEAD")) {
        observed.commit = parsePatchworksConfig(await readFile(configPath, "utf8")).commit;
        observed.tracked = await readFile(path.join(project, "hello.txt"), "utf8");
        observed.added = await readFile(path.join(project, "added", "new[1].txt"), "utf8");
        await writeFile(path.join(project, "added", "new1.txt"), "new untracked work\n");
        await writeFile(path.join(project, "added", "notes.local"), "new ignored work\n");
        await writeFile(path.join(project, "staged.txt"), "new staged work\n");
        await git(project, "add", "--", "staged.txt");
        throw failure;
      }
      return realGit(args, options);
    };

    await expect(runPatchworksUpdate({ workspace: project, gitRunner })).rejects.toBe(failure);
    expect(observed).toEqual({
      commit: nextCommit,
      tracked: "version two\n",
      added: "generated\n",
    });
    expect(await readFile(configPath)).toEqual(originalConfig);
    expect(await readFile(path.join(project, "hello.txt"), "utf8")).toBe("version one\n");
    await expect(access(path.join(project, "added", "new[1].txt"))).rejects.toThrow("ENOENT");
    expect(await readFile(path.join(project, "added", "new1.txt"), "utf8")).toBe(
      "new untracked work\n",
    );
    expect(await readFile(path.join(project, "added", "notes.local"), "utf8")).toBe(
      "new ignored work\n",
    );
    expect(await git(project, "diff", "--cached", "--name-only")).toBe("staged.txt");
    await expect(access(path.join(project, ".git", "patchworks.lock"))).rejects.toThrow("ENOENT");
    expect(await git(project, "for-each-ref", "refs/patchworks")).toBe("");

    await git(project, "reset", "--", "staged.txt");
    await rm(path.join(project, "staged.txt"));
    await rm(path.join(project, "added", "new1.txt"));
    await expect(runPatchworksUpdate({ workspace: project })).resolves.toMatchObject({
      nextCommit,
      status: "updated",
    });
    expect(await readFile(path.join(project, "added", "notes.local"), "utf8")).toBe(
      "new ignored work\n",
    );
  });

  it("preserves the update failure and releases the lock even when ref cleanup fails", async () => {
    const { project } = await fixture();
    const realGit = createGitRunner(project);
    const failure = new Error("injected template history failure");
    const gitRunner: GitRunner = async (args, options) => {
      if (args[0] === "cat-file") throw failure;
      if (args[0] === "update-ref" && args[1] === "-d") {
        throw new Error("injected ref cleanup failure");
      }
      return realGit(args, options);
    };

    const update = runPatchworksUpdate({ workspace: project, gitRunner });
    await expect(update).rejects.toHaveProperty("cause", failure);
    await expect(update).rejects.toThrow(
      /injected template history failure[\s\S]*injected ref cleanup failure/,
    );
    await expect(runPatchworksUpdate({ workspace: project })).resolves.toMatchObject({
      status: "up-to-date",
    });
  });

  it("reports a null replacement lock and leaves it in place", async () => {
    const { project } = await fixture();
    const lockPath = path.join(project, ".git", "patchworks.lock");
    const realGit = createGitRunner(project);
    const gitRunner: GitRunner = async (args, options) => {
      if (args[0] === "update-ref" && args[1] === "-d") {
        await writeFile(lockPath, "null\n");
      }
      return realGit(args, options);
    };

    const result = await runPatchworksUpdate({ workspace: project, gitRunner });
    expect(result.status).toBe("up-to-date");
    expect(result.warnings).toEqual([
      `Release the update lock: Expected a JSON object in the update lock at ${lockPath}, found null`,
    ]);
    expect(await readFile(lockPath, "utf8")).toBe("null\n");
    expect(await git(project, "for-each-ref", "refs/patchworks")).toBe("");
  });

  it("removes only the conflict artifacts it generated after a later failure", async () => {
    const { project, template } = await fixture();
    await writeFile(path.join(project, "hello.txt"), "downstream version\n");
    await commitAll(project, "customize the project");
    await writeFile(path.join(template, "hello.txt"), "upstream version\n");
    const nextCommit = await commitAll(template, "introduce a conflict");
    const conflictDirectory = path.join(project, ".patchworks-rejects", nextCommit);
    const reject = path.join(conflictDirectory, "files", "hello.txt.rej");
    const note = path.join(conflictDirectory, "files", "notes.txt");
    const realGit = createGitRunner(project);
    const failure = new Error("injected conflict result failure");
    let generatedReject: string | undefined;
    const gitRunner: GitRunner = async (args, options) => {
      if (args[0] === "diff" && args.includes("HEAD")) {
        generatedReject = await readFile(reject, "utf8");
        await writeFile(note, "keep these notes\n");
        throw failure;
      }
      return realGit(args, options);
    };

    await expect(runPatchworksUpdate({ workspace: project, gitRunner })).rejects.toBe(failure);
    expect(generatedReject).toContain("upstream version");
    expect(await readFile(note, "utf8")).toBe("keep these notes\n");
    await expect(access(reject)).rejects.toThrow("ENOENT");
    await expect(access(path.join(conflictDirectory, "template.patch"))).rejects.toThrow("ENOENT");
    expect(await git(project, "diff", "--name-only", "HEAD")).toBe("");
  });

  it("refuses to clean a generated file through a newly introduced symlink ancestor", async () => {
    const { project, root, template } = await fixture();
    await mkdir(path.join(template, "added"));
    await writeFile(path.join(template, "added", "file.txt"), "generated\n");
    await commitAll(template, "add a nested file");
    const outside = path.join(root, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "file.txt"), "keep this file\n");
    const realGit = createGitRunner(project);
    const failure = new Error("injected result collection failure");
    const gitRunner: GitRunner = async (args, options) => {
      if (args[0] === "diff" && args.includes("HEAD")) {
        await rename(path.join(project, "added"), path.join(project, "moved"));
        await symlink(outside, path.join(project, "added"), "dir");
        throw failure;
      }
      return realGit(args, options);
    };

    const update = runPatchworksUpdate({ workspace: project, gitRunner });
    await expect(update).rejects.toHaveProperty("cause", failure);
    await expect(update).rejects.toThrow("unsafe path added");
    expect(await readFile(path.join(outside, "file.txt"), "utf8")).toBe("keep this file\n");
    expect(await git(project, "diff", "--name-only", "HEAD")).toBe("");
    await expect(access(path.join(project, ".git", "patchworks.lock"))).rejects.toThrow("ENOENT");
  });

  it("never overwrites an existing ignored template target", async () => {
    const repositories = await fixture();
    await writeFile(path.join(repositories.project, ".gitignore"), ".env.local\n");
    await commitAll(repositories.project, "Ignore local environment");
    await writeFile(path.join(repositories.project, ".env.local"), "SECRET=downstream\n");
    await writeFile(path.join(repositories.template, ".env.local"), "TEMPLATE=value\n");
    await commitAll(repositories.template, "add env local");

    await expect(runPatchworksUpdate({ workspace: repositories.project })).rejects.toThrow(
      "already exists as an ignored or untracked file",
    );
    expect(await readFile(path.join(repositories.project, ".env.local"), "utf8")).toBe(
      "SECRET=downstream\n",
    );
    expect(await git(repositories.project, "status", "--porcelain")).toBe("");
  });

  it("requires explicit rebase for rewritten first-parent history", async () => {
    const repositories = await fixture();
    // Retain the old template object in the child so history topology, rather
    // than object availability, is what Patchworks evaluates.
    await git(
      repositories.project,
      "fetch",
      "--no-tags",
      repositories.template,
      repositories.firstCommit,
    );
    await git(repositories.template, "checkout", "--orphan", "rewritten");
    await writeFile(path.join(repositories.template, "hello.txt"), "rewritten history\n");
    await commitAll(repositories.template, "rewritten root");
    await git(repositories.template, "branch", "-M", "main");

    await expect(runPatchworksUpdate({ workspace: repositories.project })).rejects.toThrow(
      "not on the first-parent history",
    );

    const result = await runPatchworksUpdate({
      workspace: repositories.project,
      rebase: true,
    });
    expect(result.rebased).toBe(true);
    expect(result.commitMessage).toContain("rebase");
    expect(await readFile(path.join(repositories.project, "hello.txt"), "utf8")).toBe(
      "rewritten history\n",
    );
  });

  it("rolls back every generated file if the reject directory is unsafe", async () => {
    const repositories = await fixture();
    const outside = path.join(repositories.root, "outside");
    await mkdir(outside);
    await symlink("../outside", path.join(repositories.project, ".patchworks-rejects"));
    await writeFile(path.join(repositories.project, "hello.txt"), "downstream edit\n");
    await commitAll(repositories.project, "downstream conflict and unsafe link");
    await writeFile(path.join(repositories.template, "hello.txt"), "upstream edit\n");
    await commitAll(repositories.template, "upstream conflict");

    await expect(runPatchworksUpdate({ workspace: repositories.project })).rejects.toThrow(
      "symbolic links are not allowed",
    );
    expect(await readFile(path.join(repositories.project, "hello.txt"), "utf8")).toBe(
      "downstream edit\n",
    );
    expect(
      parsePatchworksConfig(
        await readFile(path.join(repositories.project, ".patchworks.json"), "utf8"),
      ),
    ).toMatchObject({ commit: repositories.firstCommit });
    expect(await git(repositories.project, "status", "--porcelain")).toBe("");
  });

  it("reports missing pruned commits without mutating the project", async () => {
    const repositories = await fixture();
    await writePatchworksConfig(repositories.project, repositories.template, "f".repeat(40));
    await commitAll(repositories.project, "missing commit fixture");

    await expect(runPatchworksUpdate({ workspace: repositories.project })).rejects.toThrow(
      "is unavailable",
    );
    await expect(
      runPatchworksUpdate({ workspace: repositories.project, rebase: true }),
    ).rejects.toThrow("is unavailable");
    expect(await git(repositories.project, "status", "--porcelain")).toBe("");
  });

  it("advances only child metadata when the template changes its own config", async () => {
    const repositories = await fixture();
    await writeFile(
      path.join(repositories.template, ".patchworks.json"),
      '{"template":"parent-owned"}\n',
    );
    const nextCommit = await commitAll(repositories.template, "change parent metadata only");

    const result = await runPatchworksUpdate({ workspace: repositories.project });
    expect(result.nextCommit).toBe(nextCommit);
    expect(result.changedFiles).toEqual([".patchworks.json"]);
  });
});
