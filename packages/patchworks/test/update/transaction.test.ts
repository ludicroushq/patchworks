import {
  access,
  chmod,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitRunner } from "../../src/core/git.js";
import { runPatchworksUpdate } from "../../src/update/index.js";
import { commitAll, createBasicRepositories, git, writePatchworksConfig } from "./helpers.js";
import type { TestRepository } from "./helpers.js";

describe("update transaction ownership", () => {
  let repos: TestRepository;

  beforeEach(async () => {
    repos = await createBasicRepositories();
  });

  afterEach(async () => {
    await rm(repos.root, { recursive: true, force: true });
  });

  async function failAfterApply(edit: () => Promise<void>) {
    const { project } = repos;
    const realGit = createGitRunner(project);
    const failure = new Error("failed to collect the result");
    let injected = false;
    await expect(
      runPatchworksUpdate({
        workspace: project,
        gitRunner: async (args, options) => {
          if (!injected && args[0] === "diff" && args.includes("HEAD")) {
            injected = true;
            await edit();
            throw failure;
          }
          return realGit(args, options);
        },
      }),
    ).rejects.toThrow(failure.message);
    expect(injected).toBe(true);
    await expect(access(join(project, ".git", "patchworks.lock"))).rejects.toThrow("ENOENT");
    expect(await git(project, "for-each-ref", "refs/patchworks")).toBe("");
  }

  async function expectUnchanged() {
    const { project } = repos;
    expect(await git(project, "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(await git(project, "write-tree")).toBe(await git(project, "rev-parse", "HEAD^{tree}"));
    expect(await readFile(join(project, ".patchworks.json"), "utf8")).toBe(
      (await git(project, "show", "HEAD:.patchworks.json")) + "\n",
    );
  }

  async function failCheckoutFilter(project: string, clean = "cat") {
    await writeFile(join(project, ".git", "info", "attributes"), "hello.txt filter=fixture\n");
    await git(project, "config", "filter.fixture.clean", clean);
    await git(project, "config", "filter.fixture.smudge", "false");
    await git(project, "config", "filter.fixture.required", "true");
  }

  async function conflict() {
    const { project, template } = repos;
    await writeFile(join(project, "hello.txt"), "local\n");
    await commitAll(project, "customize");
    await writeFile(join(template, "hello.txt"), "template\n");
    await writeFile(join(template, "added.txt"), "clean addition\n");
    return commitAll(template, "change both files");
  }

  it.each(["hello.txt.rej", "hello.txt.rej/note"])(
    "refuses a conflicting patch containing %s before writing",
    async (name) => {
      const { project, template } = repos;
      await conflict();
      if (name.includes("/")) await mkdir(join(template, "hello.txt.rej"));
      await writeFile(join(template, name), "template payload\n");
      await git(template, "add", "-A");
      await git(template, "commit", "--amend", "--no-edit");
      await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow(/hello\.txt\.rej/);
      await expectUnchanged();
    },
  );

  it("does not remove a user's reject siblings or edited conflict artifacts on rollback", async () => {
    const { project } = repos;
    const commit = await conflict();
    const moved = join(project, ".patchworks-rejects", commit, "files", "hello.txt.rej");
    const originalIndex = await git(project, "ls-files", "--stage");
    const siblings = [join(project, "hello.txt.rej"), join(project, "added.txt.rej")];
    const local = [...siblings, moved];
    await failAfterApply(async () => {
      await Promise.all(local.map((file) => writeFile(file, "handwritten notes\n")));
    });
    expect(await Promise.all(local.map((file) => readFile(file, "utf8")))).toEqual(
      local.map(() => "handwritten notes\n"),
    );
    expect(await git(project, "ls-files", "--stage")).toBe(originalIndex);
    await expect(access(join(project, "added.txt"))).rejects.toThrow("ENOENT");
    await expect(
      access(join(project, ".patchworks-rejects", commit, "template.patch")),
    ).rejects.toThrow("ENOENT");
    expect(await readFile(join(project, "hello.txt"), "utf8")).toBe("local\n");
  });

  it("preserves later worktree and index edits even on the exact paths it touched", async () => {
    const { project, template } = repos;
    await writeFile(join(template, "hello.txt"), "new version\n");
    await writeFile(join(template, "generated.txt"), "generated\n");
    await writeFile(join(template, "temporary.txt"), "remove me\n");
    await commitAll(template, "update");
    await failAfterApply(async () => {
      await writeFile(join(project, "hello.txt"), "new unstaged work\n");
      await writeFile(join(project, "generated.txt"), "new staged work\n");
      await git(project, "add", "generated.txt");
      await writeFile(join(project, "generated.txt"), "newer unstaged work\n");
    });
    expect(await readFile(join(project, "hello.txt"), "utf8")).toBe("new unstaged work\n");
    expect(await git(project, "show", ":generated.txt")).toBe("new staged work");
    expect(await readFile(join(project, "generated.txt"), "utf8")).toBe("newer unstaged work\n");
    await expect(access(join(project, "temporary.txt"))).rejects.toThrow("ENOENT");
    expect(await git(project, "diff", "--name-only", "--", ".patchworks.json")).toBe("");
  });

  it("does not claim newly visible local files when ignore rules change", async () => {
    const { project, template } = repos;
    await Promise.all(
      [project, template].map((dir) => writeFile(join(dir, ".gitignore"), "cache.*\n")),
    );
    const start = await commitAll(template, "ignore cache");
    await writePatchworksConfig(project, template, start);
    await commitAll(project, "ignore cache");
    await writeFile(join(project, "cache.rej"), "local\n");
    await writeFile(join(project, "cache.dat"), "private\n");
    await writeFile(join(project, "cache.\n::warning::text"), "unusual\n");
    await writeFile(join(template, ".gitignore"), "other\n");
    await commitAll(template, "stop ignoring");
    const progress: string[] = [];
    const result = await runPatchworksUpdate({
      workspace: project,
      onProgress: (message) => {
        progress.push(message);
      },
    });
    expect(result.warnings).toEqual([
      "Patchworks excluded other local changes from this update. Review them separately with git status before staging files.",
    ]);
    expect(progress).toContain(result.warnings[0]);
    expect(progress.join("\n")).not.toContain("::warning::");
    expect(result.changedFiles).toEqual([".gitignore", ".patchworks.json"]);
    expect(result.status).toBe("updated");
    expect(result.rejectFiles).toEqual([]);
    expect(await readFile(join(project, "cache.rej"), "utf8")).toBe("local\n");
    expect(await readFile(join(project, "cache.dat"), "utf8")).toBe("private\n");
  });

  it("refuses a plain file replaced with a directory before changing the index", async () => {
    const { project, template } = repos;
    await rm(join(template, "hello.txt"));
    await mkdir(join(template, "hello.txt"));
    await writeFile(join(template, "hello.txt", "child"), "replacement\n");
    await commitAll(template, "replace file with directory");
    await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow(
      /file-to-directory.*hello\.txt/i,
    );
    await expectUnchanged();
  });

  it("restores the exact gitlink and empty checkout after a nested replacement fails, then retries", async () => {
    const { template, project } = repos;
    await setupGitlink();
    await git(template, "update-index", "--force-remove", "item");
    await mkdir(join(template, "item", "deep"));
    await writeFile(join(template, "item", "deep", "child"), "replacement\n");
    const end = await commitAll(template, "replace gitlink");
    const index = await git(project, "ls-files", "--stage");
    await failAfterApply(async () => {});
    await expectUnchanged();
    expect(await git(project, "ls-files", "--stage")).toBe(index);
    expect(await readdir(join(project, "item"))).toEqual([]);
    const result = await runPatchworksUpdate({ workspace: project });
    expect(result).toMatchObject({ status: "updated", nextCommit: end, stagedFiles: ["item"] });
    expect(await readFile(join(project, "item", "deep", "child"), "utf8")).toBe("replacement\n");
  });

  it.each([" ", "\r"])(
    "updates only the named sibling when its root ends in %j",
    async (suffix) => {
      const { project, template } = repos;
      const sibling = project + suffix;
      await git(repos.root, "clone", "--quiet", project, sibling);
      await writeFile(join(template, "hello.txt"), "only the sibling\n");
      await commitAll(template, "update");
      await runPatchworksUpdate({ workspace: sibling });
      expect(await readFile(join(sibling, "hello.txt"), "utf8")).toBe("only the sibling\n");
      await expectUnchanged();
    },
  );

  it.each(["--skip-worktree", "--assume-unchanged"])(
    "refuses to update a path hidden by %s",
    async (flag) => {
      const { project, template } = repos;
      await git(project, "update-index", flag, "hello.txt");
      await writeFile(join(project, "hello.txt"), "my copy\n");
      await writeFile(join(template, "hello.txt"), "template copy\n");
      await commitAll(template, "update");
      await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow(
        /hello.txt.*skip-worktree|skip-worktree.*hello.txt/,
      );
      expect(await readFile(join(project, "hello.txt"), "utf8")).toBe("my copy\n");
      await expectUnchanged();
    },
  );

  it("stops before applying a conflicted patch that also moves a gitlink", async () => {
    const { template, project } = repos;
    const start = await setupGitlink();
    await writeFile(join(project, "hello.txt"), "local\n");
    await commitAll(project, "track pointer and customize");
    await git(template, "update-index", "--cacheinfo", `160000,${start},item`);
    await writeFile(join(template, "hello.txt"), "upstream\n");
    await commitAll(template, "update pointer and text");
    await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow("gitlink item");
    await expectUnchanged();
  });

  it("leaves a populated submodule alone when a template would write into its checkout", async () => {
    const { template, project } = repos;
    await setupGitlink();
    await git(template, "update-index", "--force-remove", "item");
    await writeFile(join(template, "item", "child"), "replacement\n");
    await commitAll(template, "replace gitlink");
    const keep = join(project, "item", "local");
    await writeFile(keep, "my copy\n");
    await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow(/populated gitlink/);
    expect(await readFile(keep, "utf8")).toBe("my copy\n");
    await expectUnchanged();
  });

  it("rolls back an interrupted reject apply instead of advancing tracking", async () => {
    const { project } = repos;
    await conflict();
    const realGit = createGitRunner(project);
    await expect(
      runPatchworksUpdate({
        workspace: project,
        gitRunner: async (args, options) => {
          const result = await realGit(args, options);
          return args.includes("--reject")
            ? { ...result, code: 128, stderr: "interrupted" }
            : result;
        },
      }),
    ).rejects.toThrow("interrupted");
    await expectUnchanged();
    expect(await runPatchworksUpdate({ workspace: project })).toMatchObject({
      status: "conflicts",
    });
  });

  it("keeps the whole worktree and index when a required smudge filter fails, then retries", async () => {
    const { project, template } = repos;
    await Promise.all(
      [project, template].map((directory) => writeFile(join(directory, "later.txt"), "old tail\n")),
    );
    await writeFile(join(project, ".gitattributes"), "hello.txt filter=fixture\n");
    const current = await commitAll(template, "base with later file");
    await writePatchworksConfig(project, template, current);
    await commitAll(project, "prepare checkout filter");
    await git(project, "config", "filter.fixture.clean", "cat");
    await git(project, "config", "filter.fixture.smudge", "false");
    await git(project, "config", "filter.fixture.required", "true");
    await writeFile(join(template, "added.txt"), "added\n");
    await writeFile(join(template, "hello.txt"), "new version\n");
    await writeFile(join(template, "later.txt"), "new tail\n");
    const next = await commitAll(template, "update filtered file between other changes");

    await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow(/filter/);
    await expect(access(join(project, "added.txt"))).rejects.toThrow("ENOENT");
    expect(await readFile(join(project, "hello.txt"), "utf8")).toBe("version one\n");
    expect(await readFile(join(project, "later.txt"), "utf8")).toBe("old tail\n");
    await expectUnchanged();
    await git(project, "config", "filter.fixture.smudge", "cat");
    await expect(runPatchworksUpdate({ workspace: project })).resolves.toMatchObject({
      status: "updated",
      nextCommit: next,
      stagedFiles: [],
    });
    expect(await readFile(join(project, "hello.txt"), "utf8")).toBe("new version\n");
    expect(await readFile(join(project, "later.txt"), "utf8")).toBe("new tail\n");
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "restores a partially written patch when Git cannot create a file, then retries",
    async () => {
      const { project, template } = repos;
      await writeFile(join(template, "a.txt"), "addition\n");
      await mkdir(join(template, "blocked"));
      await writeFile(join(template, "blocked/new.txt"), "cannot write\n");
      await writeFile(join(template, "hello.txt"), "updated\n");
      const next = await commitAll(template, "add files and change hello");
      const blocked = join(project, "blocked");
      await mkdir(blocked, { mode: 0o555 });
      try {
        await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow(
          /blocked\/new.txt/,
        );
        await expectUnchanged();
        expect(await readFile(join(project, "hello.txt"), "utf8")).toBe("version one\n");
        expect(await readdir(blocked)).toEqual([]);
      } finally {
        await chmod(blocked, 0o755);
      }
      await expect(runPatchworksUpdate({ workspace: project })).resolves.toMatchObject({
        status: "updated",
        nextCommit: next,
      });
    },
  );

  it("leaves the checkout alone if Git could not acquire its index lock", async () => {
    const { project, template } = repos;
    await writeFile(join(template, "hello.txt"), "updated\n");
    await commitAll(template, "change hello");
    const lock = join(project, ".git", "index.lock");
    const run = createGitRunner(project);
    const operations: string[] = [];
    await expect(
      runPatchworksUpdate({
        workspace: project,
        gitRunner: async (args, options) => {
          if (args[0] === "apply" && args[1] === "--index") await writeFile(lock, "busy");
          if (options?.indexFile || args.includes("restore")) operations.push(args.join(" "));
          return run(args, options);
        },
      }),
    ).rejects.toThrow(/index\.lock/);
    expect(operations).toEqual([]);
    expect(await readFile(lock, "utf8")).toBe("busy");
    await rm(lock);
    await expectUnchanged();
  });

  it("restores other files even if a required filter also refuses to clean the truncated file", async () => {
    const { project, template } = repos;
    await failCheckoutFilter(project, "grep .");
    await writeFile(join(template, "added.txt"), "added\n");
    await writeFile(join(template, "hello.txt"), "updated\n");
    await commitAll(template, "change hello and add file");
    await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow(/smudge filter/);
    expect(await readFile(join(project, "hello.txt"), "utf8")).toBe("version one\n");
    await expectUnchanged();
  });

  it("restores a directory replaced before a filtered write fails", async () => {
    const { project, template } = repos;
    await Promise.all(
      [template, project].map(async (repo) => {
        await mkdir(join(repo, "assets"));
        await writeFile(join(repo, "assets/original"), "original\n");
      }),
    );
    const current = await commitAll(template, "original directory");
    await writePatchworksConfig(project, template, current);
    await commitAll(project, "track directory");
    await failCheckoutFilter(project);
    await rm(join(template, "assets"), { recursive: true });
    await writeFile(join(template, "assets"), "file\n");
    await symlink("assets", join(template, "copy"));
    await writeFile(join(template, "hello.txt"), "updated\n");
    await commitAll(template, "replace directory, add link, update filtered file");
    await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow(/smudge filter/);
    expect(await readFile(join(project, "assets/original"), "utf8")).toBe("original\n");
    await expectUnchanged();
  });

  it("restores known losses and keeps unverified files when the recovery index cannot be written", async () => {
    const { project, template } = repos;
    await failCheckoutFilter(project);
    await writeFile(join(template, "added.txt"), "addition\n");
    await writeFile(join(template, "hello.txt"), "updated\n");
    await commitAll(template, "apply before filter error");
    const realGit = createGitRunner(project);
    await expect(
      runPatchworksUpdate({
        workspace: project,
        gitRunner: async (args, options) => {
          if (args[0] === "read-tree" && options?.indexFile) throw new Error("disk full");
          return realGit(args, options);
        },
      }),
    ).rejects.toThrow(/smudge filter[\s\S]*disk full[\s\S]*Preserved.+added\.txt/);
    expect(await readFile(join(project, "hello.txt"), "utf8")).toBe("version one\n");
    expect(await readFile(join(project, "added.txt"), "utf8")).toBe("addition\n");
    expect(await git(project, "status", "--porcelain")).toBe("?? added.txt");
  });

  async function preparePartialWrite(convert: boolean) {
    const { project, template } = repos;
    await failCheckoutFilter(project);
    await git(project, "config", "core.autocrlf", String(convert));
    await writeFile(join(template, "added.txt"), "added\n");
    await writeFile(join(template, "hello.txt"), "updated\n");
    return commitAll(template, "insert addition before filtered file");
  }

  it("rolls back a CRLF checkout after a partial write and permits a clean retry", async () => {
    const { project } = repos;
    const next = await preparePartialWrite(true);
    await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow(/smudge filter/);
    await expectUnchanged();
    await git(project, "config", "filter.fixture.smudge", "cat");
    await expect(runPatchworksUpdate({ workspace: project })).resolves.toMatchObject({
      status: "updated",
      nextCommit: next,
    });
    expect(await readFile(join(project, "added.txt"), "utf8")).toBe("added\r\n");
  });

  it.each(["line endings", "executable bit"])(
    "preserves a later change to the %s of a partially written file",
    async (edit) => {
      const { project } = repos;
      const added = join(project, "added.txt");
      const convert = edit === "line endings";
      await preparePartialWrite(convert);
      const realGit = createGitRunner(project);
      let written;
      await expect(
        runPatchworksUpdate({
          workspace: project,
          gitRunner: async (args, options) => {
            const result = await realGit(args, options);
            if (args[0] === "apply" && args[1] === "--index") {
              written = await readFile(added, "utf8");
              if (convert) await writeFile(added, "added\n");
              else await chmod(added, 0o755);
            }
            return result;
          },
        }),
      ).rejects.toThrow(
        /smudge filter[\s\S]*Preserved an unexpected working tree change at added\.txt/,
      );
      expect(written).toBe(convert ? "added\r\n" : "added\n");
      expect(await readFile(added, "utf8")).toBe("added\n");
      expect(Boolean((await stat(added)).mode & 0o100)).toBe(edit === "executable bit");
      expect(await readFile(join(project, "hello.txt"), "utf8")).toBe("version one\n");
      expect(await git(project, "status", "--porcelain")).toBe("?? added.txt");
    },
  );

  it("preserves edits made beside a failed filtered write", async () => {
    const { project, template } = repos;
    await failCheckoutFilter(project);
    await writeFile(join(template, "a.txt"), "created\n");
    await writeFile(join(template, "b.txt"), "created\n");
    await writeFile(join(template, "hello.txt"), "updated\n");
    await commitAll(template, "filtered patch");
    const realGit = createGitRunner(project);
    await expect(
      runPatchworksUpdate({
        workspace: project,
        gitRunner: async (args, options) => {
          const result = await realGit(args, options);
          if (args[0] === "apply" && args[1] === "--index") {
            await writeFile(join(project, "a.txt"), "edited\n");
            await writeFile(join(project, "hello.txt"), "personal\n");
          }
          return result;
        },
      }),
    ).rejects.toThrow(/Preserved an unexpected working tree change/);
    expect(await readFile(join(project, "a.txt"), "utf8")).toBe("edited\n");
    expect(await readFile(join(project, "hello.txt"), "utf8")).toBe("personal\n");
    await expect(access(join(project, "b.txt"))).rejects.toThrow("ENOENT");
    expect(await git(project, "diff", "--cached", "--name-only")).toBe("");
  });

  it.each(["hello.txt", ".patchworks.json", "new.txt"])(
    "preserves an edit to %s between the successful check and apply",
    async (file) => {
      const { project, template } = repos;
      await writeFile(join(template, "hello.txt"), "new version\n");
      await writeFile(join(template, "new.txt"), "new addition\n");
      await commitAll(template, "update");
      const realGit = createGitRunner(project);
      let injected = false;
      await expect(
        runPatchworksUpdate({
          workspace: project,
          gitRunner: async (args, options) => {
            if (args[0] === "apply" && args[1] === "--index") {
              injected = true;
              await writeFile(join(project, file), "mid-run edits\n");
            }
            return realGit(args, options);
          },
        }),
      ).rejects.toThrow(/does not match index|already exists|\.patchworks.json.*changed/);
      expect(injected).toBe(true);
      expect(await readFile(join(project, file), "utf8")).toBe("mid-run edits\n");
      expect(await git(project, "diff", "--name-only", "HEAD")).toBe(
        file === "new.txt" ? "" : file,
      );
      expect(await git(project, "diff", "--cached", "--name-only")).toBe("");
      expect(await git(project, "ls-files", "--others", "--exclude-standard")).toBe(
        file === "new.txt" ? file : "",
      );
    },
  );

  async function setupGitlink() {
    const { template, project, firstCommit } = repos;
    await Promise.all(
      [template, project].map(async (dir) => {
        await mkdir(join(dir, "item"));
        await git(dir, "update-index", "--add", "--cacheinfo", `160000,${firstCommit},item`);
      }),
    );
    const start = await commitAll(template, "track pointer");
    await writePatchworksConfig(project, template, start);
    await commitAll(project, "track pointer");
    return start;
  }

  it("keeps an ordinary gitlink replacement file unstaged for review", async () => {
    const { template, project } = repos;
    await setupGitlink();
    await git(template, "update-index", "--force-remove", "item");
    await rm(join(template, "item"), { recursive: true });
    await writeFile(join(template, "item"), "replacement\n");
    await commitAll(template, "replace gitlink");
    await failAfterApply(async () => {});
    await expectUnchanged();
    const result = await runPatchworksUpdate({ workspace: project });
    expect(result).toMatchObject({ status: "updated", stagedFiles: ["item"] });
    expect(await git(project, "diff", "--cached", "--name-status")).toBe("D\titem");
    expect(await git(project, "diff", "--name-status", "--", "item")).toBe("A\titem");
    expect(await readFile(join(project, "item"), "utf8")).toBe("replacement\n");
  });

  it("does not classify ordinary template .rej files as failed hunks", async () => {
    const { project, template } = repos;
    await writeFile(join(template, "example.rej"), "fixture\n");
    await commitAll(template, "ordinary fixture");
    const result = await runPatchworksUpdate({ workspace: project });
    expect(result).toMatchObject({
      status: "updated",
      rejectFiles: [],
      changedFiles: [".patchworks.json", "example.rej"],
    });
  });
  it("preserves a reject sibling created after the strict checks", async () => {
    const { project } = repos;
    await conflict();
    const realGit = createGitRunner(project);
    const sibling = join(project, "hello.txt.rej");
    await expect(
      runPatchworksUpdate({
        workspace: project,
        gitRunner: async (args, options) => {
          const result = await realGit(args, options);
          if (args.includes("--reverse")) await writeFile(sibling, "local notes\n");
          return result;
        },
      }),
    ).rejects.toThrow(/hello.txt.rej appeared/);
    expect(await readFile(sibling, "utf8")).toBe("local notes\n");
    expect(await git(project, "status", "--porcelain")).toBe("?? hello.txt.rej");
  });

  it("preserves a later edit to the tracking file while rolling back other files", async () => {
    const { project, template } = repos;
    await writeFile(join(template, "hello.txt"), "updated\n");
    await commitAll(template, "update");
    const config = join(project, ".patchworks.json");
    await failAfterApply(() => writeFile(config, "user changes\n"));
    expect(await readFile(config, "utf8")).toBe("user changes\n");
    expect(await git(project, "diff", "--name-only")).toBe(".patchworks.json");
  });

  it("preserves a user-staged empty file when removing other intent-to-add entries", async () => {
    const { project, template } = repos;
    await writeFile(join(template, "staged"), "template content\n");
    await writeFile(join(template, "unstaged"), "template content\n");
    await commitAll(template, "two additions");
    await failAfterApply(async () => {
      await writeFile(join(project, "staged"), "");
      await git(project, "add", "--", "staged");
      await writeFile(join(project, "unstaged"), "user content\n");
    });
    expect(await git(project, "diff", "--cached", "--name-only")).toBe("staged");
    expect(await git(project, "ls-files", "--others", "--exclude-standard")).toBe("unstaged");
    expect(await readFile(join(project, "unstaged"), "utf8")).toBe("user content\n");
  });

  it.each(["reset", "add", "reject"])(
    "preserves later changes when %s fails during preparation",
    async (phase) => {
      const { project, template } = repos;
      if (phase === "reject") await conflict();
      else {
        await writeFile(join(template, "hello.txt"), "template edit\n");
        await writeFile(join(template, "added.txt"), "generated\n");
        await commitAll(template, "template edit and addition");
      }
      const runner = createGitRunner(project);
      await expect(
        runPatchworksUpdate({
          workspace: project,
          gitRunner: async (args, opts) => {
            if (phase === "reset" ? args.includes("reset") : args.includes("--intent-to-add")) {
              await writeFile(join(project, "hello.txt"), "later user changes\n");
              await writeFile(join(project, "added.txt"), "staged by user\n");
              await git(project, "add", "--", "added.txt");
              throw new Error("failed during preparation");
            }
            return runner(args, opts);
          },
        }),
      ).rejects.toThrow("failed during preparation");
      expect(await readFile(join(project, "hello.txt"), "utf8")).toBe("later user changes\n");
      expect(await git(project, "show", ":added.txt")).toBe("staged by user");
      expect(await git(project, "diff", "--cached", "--name-only")).toBe("added.txt");
      expect(await git(project, "diff", "--name-only")).toBe("hello.txt");
      await expect(access(join(project, ".patchworks-rejects"))).rejects.toThrow("ENOENT");
    },
  );

  it("preserves an explicit later stage even if the bytes match the prepared update", async () => {
    const { template, project } = repos;
    await writeFile(join(template, "hello.txt"), "tracked update\n");
    await writeFile(join(template, "added.txt"), "new file\n");
    await commitAll(template, "update and add");
    await failAfterApply(async () => {
      await git(project, "add", "--", "hello.txt", "added.txt");
    });
    expect(await git(project, "show", ":hello.txt")).toBe("tracked update");
    expect(await git(project, "show", ":added.txt")).toBe("new file");
    expect(await git(project, "diff", "--name-only")).toBe("");
  });
});
