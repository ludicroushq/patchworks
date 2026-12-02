import { chmod, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGitRunner } from "../../src/core/git.js";
import { runPatchworksUpdate } from "../../src/update/index.js";
import {
  commitAll,
  createBasicRepositories,
  git,
  initializeGitRepository,
  writePatchworksConfig,
} from "./helpers.js";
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

describe("Patchworks update integration", () => {
  async function directoryReplacement() {
    const { template, project } = await fixture();
    await Promise.all(
      [template, project].map(async (repository) => {
        await mkdir(path.join(repository, "item", "nested"), { recursive: true });
        await writeFile(path.join(repository, "item", "nested", "child"), "original\n");
        await writeFile(path.join(repository, ".gitignore"), "*.local\n");
      }),
    );
    const current = await commitAll(template, "template: tracked directory");
    await writePatchworksConfig(project, template, current);
    await commitAll(project, "project: tracked directory");
    await rm(path.join(template, "item"), { recursive: true });
    await writeFile(path.join(template, "item"), "replacement\n");
    const next = await commitAll(template, "template: replace directory");
    return { project, template, current, next };
  }

  it("applies a tracked directory-to-file replacement without staging files", async () => {
    const { project, next } = await directoryReplacement();
    const result = await runPatchworksUpdate({ workspace: project });
    expect(result).toMatchObject({
      status: "updated",
      nextCommit: next,
      changedFiles: [".patchworks.json", "item", "item/nested/child"],
      stagedFiles: [],
    });
    expect(await readFile(path.join(project, "item"), "utf8")).toBe("replacement\n");
  });

  it("preserves ignored files in a directory a patch would replace", async () => {
    const { project } = await directoryReplacement();
    const ignored = path.join(project, "item", "notes.local");
    await writeFile(ignored, "keep\n");
    await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow(
      "already exists as an ignored or untracked file",
    );
    expect(await readFile(ignored, "utf8")).toBe("keep\n");
  });

  it("rolls back when the resulting ignore rules hide a replacement file", async () => {
    const { project, template } = await directoryReplacement();
    await writeFile(path.join(template, ".gitignore"), "*.local\nitem\n");
    await git(template, "add", "--", ".gitignore");
    await git(template, "commit", "--amend", "--no-edit");

    await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow(
      "Replacement file item is ignored by Git",
    );
    expect(await readFile(path.join(project, "item", "nested", "child"), "utf8")).toBe(
      "original\n",
    );
    expect(await readFile(path.join(project, ".gitignore"), "utf8")).toBe("*.local\n");
    expect(await git(project, "status", "--porcelain")).toBe("");
  });

  it("stops before mutating an update when a directory replacement fails the strict check", async () => {
    const { project, template } = await directoryReplacement();
    await writeFile(path.join(template, "hello.txt"), "template edit\n");
    await git(template, "add", "--", "hello.txt");
    await git(template, "commit", "--amend", "--no-edit");
    const child = path.join(project, "item", "nested", "child");
    await writeFile(child, "downstream edit\n");
    await commitAll(project, "project: edit the tracked child");

    await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow(
      "Cannot safely apply the directory-to-file replacement at item",
    );
    expect(await readFile(child, "utf8")).toBe("downstream edit\n");
    expect(await readFile(path.join(project, "hello.txt"), "utf8")).toBe("version one\n");
    expect(await git(project, "status", "--porcelain")).toBe("");
  });

  it("stops before replacing a tracked directory with a gitlink", async () => {
    const { project, template, current } = await directoryReplacement();
    await rm(path.join(template, "item"));
    await git(template, "update-index", "--add", "--cacheinfo", `160000,${current},item`);
    await git(template, "commit", "--amend", "--no-edit");

    await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow(
      "Cannot replace tracked directory item with a gitlink",
    );
    expect(await readFile(path.join(project, "item", "nested", "child"), "utf8")).toBe(
      "original\n",
    );
    expect(await git(project, "status", "--porcelain")).toBe("");
  });

  it("restores a replaced tracked directory after a later error", async () => {
    const { project } = await directoryReplacement();
    const realGit = createGitRunner(project);
    const failure = new Error("injected status collection failure");
    await expect(
      runPatchworksUpdate({
        workspace: project,
        gitRunner: async (args, options) => {
          if (args[0] === "diff" && args.includes("HEAD")) throw failure;
          return realGit(args, options);
        },
      }),
    ).rejects.toBe(failure);
    expect(await readFile(path.join(project, "item", "nested", "child"), "utf8")).toBe(
      "original\n",
    );
    expect(await git(project, "status", "--porcelain")).toBe("");
  });

  it("applies exactly one template commit and leaves no persistent remote", async () => {
    const repositories = await fixture();
    await writeFile(path.join(repositories.template, "hello.txt"), "version two\n", "utf8");
    const secondCommit = await commitAll(repositories.template, "template: version two");

    const remotesBefore = await git(repositories.project, "remote");
    const progress: string[] = [];
    const result = await runPatchworksUpdate({
      workspace: repositories.project,
      onProgress: (message) => {
        progress.push(message);
      },
    });

    expect(await readFile(path.join(repositories.project, "hello.txt"), "utf8")).toBe(
      "version two\n",
    );
    expect(result).toMatchObject({
      status: "updated",
      hasChanges: true,
      hadConflicts: false,
      rebased: false,
      currentCommit: repositories.firstCommit,
      nextCommit: secondCommit,
    });
    expect(result.changedFiles).toEqual([".patchworks.json", "hello.txt"]);
    expect(result.prBody).toContain("template: version two");
    expect(progress).toEqual([
      `Running Patchworks update from ${await realpath(repositories.project)}`,
      `Template repository: ${repositories.template} (branch "main")`,
      `Current template commit: ${repositories.firstCommit.slice(0, 12)}`,
      "Fetching template history...",
      `Next template commit: ${repositories.firstCommit.slice(0, 12)} -> ${secondCommit.slice(0, 12)}`,
      "Patchworks update prepared successfully.",
    ]);
    expect(await git(repositories.project, "remote")).toBe(remotesBefore);
    expect(
      await git(repositories.project, "for-each-ref", "--format=%(refname)", "refs/patchworks"),
    ).toBe("");
  });

  it("updates a legacy config without adding a branch or dropping unknown fields", async () => {
    const { firstCommit, project, template } = await fixture();
    const configPath = path.join(project, ".patchworks.json");
    const config = {
      commit: firstCommit.toUpperCase(),
      template: { repository: "../template", custom: "keep" },
      custom: { source: "legacy" },
    };
    await writeFile(configPath, JSON.stringify(config));
    await commitAll(project, "Use legacy tracking config");
    await writeFile(path.join(template, "hello.txt"), "version two\n");
    const nextCommit = await commitAll(template, "template: version two");

    const result = await runPatchworksUpdate({ workspace: project });

    expect(result).toMatchObject({ status: "updated", currentCommit: firstCommit, nextCommit });
    expect(result.prBody).toContain("(branch `main`)");
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({
      ...config,
      commit: nextCommit,
    });
  });

  it("rolls back and reapplies exact paths and bytes for unusual filenames", async () => {
    const { project, template } = await fixture();
    const tracked = "-更新 notes\ncontinued.txt";
    const added = "new notes\ncontinued.txt";
    const previousBytes = Buffer.from([0, 1, 255]);
    const updatedBytes = Buffer.from([0, 2, 128]);
    const addedBytes = Buffer.from([0, 3, 254]);
    await Promise.all(
      [template, project].map((repository) =>
        writeFile(path.join(repository, tracked), previousBytes),
      ),
    );
    const currentCommit = await commitAll(template, "add unusual tracked filename");
    await writePatchworksConfig(project, template, currentCommit);
    await commitAll(project, "track the corresponding template commit");
    await writeFile(path.join(template, tracked), updatedBytes);
    await writeFile(path.join(template, added), addedBytes);
    const nextCommit = await commitAll(template, "update files with unusual names");

    const realGit = createGitRunner(project);
    const failure = new Error("injected status collection failure");
    await expect(
      runPatchworksUpdate({
        workspace: project,
        gitRunner: async (args, options) => {
          if (args[0] === "diff" && args.includes("HEAD")) throw failure;
          return realGit(args, options);
        },
      }),
    ).rejects.toBe(failure);
    expect(await readFile(path.join(project, tracked))).toEqual(previousBytes);
    await expect(readFile(path.join(project, added))).rejects.toThrow("ENOENT");
    expect(await git(project, "status", "--porcelain")).toBe("");

    const result = await runPatchworksUpdate({ workspace: project });
    expect(result).toMatchObject({ status: "updated", currentCommit, nextCommit, stagedFiles: [] });
    const changedFiles = new Set([".patchworks.json", tracked, added]);
    expect(new Set(result.changedFiles)).toEqual(changedFiles);
    const unstaged = await git(project, "diff", "--name-only", "-z");
    expect(new Set(unstaged.split("\0").filter(Boolean))).toEqual(changedFiles);
    expect(await readFile(path.join(project, tracked))).toEqual(updatedBytes);
    expect(await readFile(path.join(project, added))).toEqual(addedBytes);
  });

  it("walks merge-heavy templates on the deterministic first-parent path", async () => {
    const repositories = await fixture();
    await git(repositories.template, "checkout", "-b", "feature");
    await writeFile(path.join(repositories.template, "feature.txt"), "feature\n", "utf8");
    await commitAll(repositories.template, "feature commit");
    await git(repositories.template, "checkout", "main");
    await writeFile(path.join(repositories.template, "main.txt"), "mainline\n", "utf8");
    const mainlineCommit = await commitAll(repositories.template, "mainline commit");
    await git(repositories.template, "merge", "--no-ff", "feature", "-m", "merge feature");

    const result = await runPatchworksUpdate({ workspace: repositories.project });
    expect(result.nextCommit).toBe(mainlineCommit);
    expect(result.changedFiles).toContain("main.txt");
    expect(result.changedFiles).not.toContain("feature.txt");
  });

  it("advances tracking without rejects when the template change is already present", async () => {
    const repositories = await fixture();
    await writeFile(path.join(repositories.template, "hello.txt"), "version two\n", "utf8");
    const secondCommit = await commitAll(repositories.template, "version two");
    await writeFile(path.join(repositories.project, "hello.txt"), "version two\n", "utf8");
    await commitAll(repositories.project, "Implement change independently");

    const result = await runPatchworksUpdate({ workspace: repositories.project });
    expect(result.nextCommit).toBe(secondCommit);
    expect(result.rejectFiles).toEqual([]);
    expect(result.changedFiles).toEqual([".patchworks.json"]);
    expect(result.warnings[0]).toContain("already present");
  });

  it("preserves exact rejects and the full patch when downstream code conflicts", async () => {
    const repositories = await fixture();
    await writeFile(path.join(repositories.template, "hello.txt"), "upstream edit\n", "utf8");
    const secondCommit = await commitAll(repositories.template, "upstream edit");
    await writeFile(path.join(repositories.project, "hello.txt"), "downstream edit\n", "utf8");
    await commitAll(repositories.project, "downstream edit");

    const progress: string[] = [];
    const result = await runPatchworksUpdate({
      workspace: repositories.project,
      onProgress: (message) => {
        progress.push(message);
      },
    });
    expect(result.status).toBe("conflicts");
    expect(result.hadConflicts).toBe(true);
    expect(progress.at(-1)).toBe(
      "Patchworks prepared the update with conflicts that require review.",
    );
    expect(result.rejectFiles).toContain(`.patchworks-rejects/${secondCommit}/files/hello.txt.rej`);
    expect(result.rejectFiles).toContain(`.patchworks-rejects/${secondCommit}/template.patch`);
    expect(
      await readFile(
        path.join(repositories.project, ".patchworks-rejects", secondCommit, "template.patch"),
        "utf8",
      ),
    ).toContain("upstream edit");
    const config: unknown = JSON.parse(
      await readFile(path.join(repositories.project, ".patchworks.json"), "utf8"),
    );
    expect(config).toMatchObject({ commit: secondCommit });
  });

  it("moves ignored reject files into a visible conflict directory", async () => {
    const repositories = await fixture();
    await writeFile(path.join(repositories.template, ".gitignore"), ".env*\n");
    await writeFile(path.join(repositories.template, ".env.example"), "TEMPLATE=one\n");
    await git(repositories.template, "add", ".gitignore");
    await git(repositories.template, "add", "--force", ".env.example");
    await git(repositories.template, "commit", "-m", "add env example");
    await runPatchworksUpdate({ workspace: repositories.project });
    await commitAll(repositories.project, "Apply env setup");

    await writeFile(path.join(repositories.template, ".env.example"), "TEMPLATE=upstream\n");
    const nextCommit = await commitAll(repositories.template, "change env example");
    await writeFile(path.join(repositories.project, ".env.example"), "TEMPLATE=downstream\n");
    await commitAll(repositories.project, "Customize env example");

    const result = await runPatchworksUpdate({ workspace: repositories.project });
    const centralizedReject = `.patchworks-rejects/${nextCommit}/files/.env.example.rej`;
    expect(result.status).toBe("conflicts");
    expect(result.rejectFiles).toContain(centralizedReject);
    await expect(
      readFile(path.join(repositories.project, ".env.example.rej"), "utf8"),
    ).rejects.toThrow("ENOENT");
    expect(await readFile(path.join(repositories.project, centralizedReject), "utf8")).toContain(
      "TEMPLATE=upstream",
    );
    expect(await git(repositories.project, "diff", "--name-only")).toContain(centralizedReject);
  });

  it("preserves renames, executable modes, binary data, and tracked ignored files", async () => {
    const repositories = await fixture();
    await writeFile(path.join(repositories.template, ".gitignore"), "*.cache\n");
    await writeFile(path.join(repositories.template, "old-name.txt"), "rename\n");
    await writeFile(path.join(repositories.template, "tracked.cache"), "one\n");
    await writeFile(path.join(repositories.template, "script.sh"), "#!/bin/sh\n");
    await git(repositories.template, "add", "-f", "tracked.cache");
    await commitAll(repositories.template, "add fixture files");

    // Advance the child through the setup commit before testing the rich diff.
    await runPatchworksUpdate({ workspace: repositories.project });
    await commitAll(repositories.project, "Apply fixture setup");

    await git(repositories.template, "mv", "old-name.txt", "new-name.txt");
    await writeFile(path.join(repositories.template, "tracked.cache"), "two\n");
    await writeFile(
      path.join(repositories.template, "binary.dat"),
      Buffer.from([0, 1, 2, 255, 10]),
    );
    await chmod(path.join(repositories.template, "script.sh"), 0o755);
    await commitAll(repositories.template, "rich git changes");

    const result = await runPatchworksUpdate({ workspace: repositories.project });
    expect(result.status).toBe("updated");
    expect(await git(repositories.project, "diff", "--cached", "--name-only")).toBe("");
    expect(result.changedFiles).toEqual(
      expect.arrayContaining(["binary.dat", "new-name.txt", "script.sh", "tracked.cache"]),
    );
    expect(await readFile(path.join(repositories.project, "binary.dat"))).toEqual(
      Buffer.from([0, 1, 2, 255, 10]),
    );
    expect((await stat(path.join(repositories.project, "script.sh"))).mode & 0o111).toBe(0o111);
    expect(await readFile(path.join(repositories.project, "tracked.cache"), "utf8")).toBe("two\n");
    await expect(readFile(path.join(repositories.project, "old-name.txt"), "utf8")).rejects.toThrow(
      "ENOENT",
    );
  });

  it("preserves Gitlink pointer updates in the index for explicit staged review", async () => {
    const repositories = await fixture();
    const dependency = path.join(repositories.root, "dependency");
    await initializeGitRepository(dependency);
    await writeFile(path.join(dependency, "dependency.txt"), "one\n");
    const dependencyV1 = await commitAll(dependency, "dependency one");
    await writeFile(path.join(dependency, "dependency.txt"), "two\n");
    const dependencyV2 = await commitAll(dependency, "dependency two");

    await git(
      repositories.template,
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${dependencyV1},vendor/dependency`,
    );
    await git(repositories.template, "commit", "-m", "add dependency pointer");
    await runPatchworksUpdate({ workspace: repositories.project });
    await commitAll(repositories.project, "Apply dependency setup");

    await git(
      repositories.template,
      "update-index",
      "--cacheinfo",
      `160000,${dependencyV2},vendor/dependency`,
    );
    await git(repositories.template, "commit", "-m", "update dependency pointer");

    const result = await runPatchworksUpdate({ workspace: repositories.project });
    expect(result.status).toBe("updated");
    expect(result.stagedFiles).toEqual(["vendor/dependency"]);
    expect(result.warnings.join("\n")).toContain("git diff --cached");
    expect(
      await git(
        repositories.project,
        "diff",
        "--cached",
        "--raw",
        "HEAD",
        "--",
        "vendor/dependency",
      ),
    ).toContain(dependencyV2.slice(0, 7));
    expect(await git(repositories.project, "diff", "--name-only")).toBe(".patchworks.json");
  });

  it("keeps child tracking metadata and reports workflow changes", async () => {
    const repositories = await fixture();
    await writeFile(
      path.join(repositories.template, ".patchworks.json"),
      '{"template":"must not replace child config"}\n',
    );
    await writeFile(path.join(repositories.template, ".github-workflow-placeholder"), "setup\n");
    await commitAll(repositories.template, "template metadata setup");
    await runPatchworksUpdate({ workspace: repositories.project });
    await commitAll(repositories.project, "Apply metadata setup");

    const workflowDirectory = path.join(repositories.template, ".github", "workflows");
    await mkdir(workflowDirectory, { recursive: true });
    await writeFile(path.join(workflowDirectory, "ci.yml"), "name: CI\n");
    await writeFile(
      path.join(repositories.template, ".patchworks.json"),
      '{"changed":"upstream"}\n',
    );
    await commitAll(repositories.template, "add workflow");

    const result = await runPatchworksUpdate({ workspace: repositories.project });
    expect(result.workflowChanges).toBe(true);
    const config: unknown = JSON.parse(
      await readFile(path.join(repositories.project, ".patchworks.json"), "utf8"),
    );
    expect(config).toMatchObject({ template: { repository: repositories.template } });
    expect(result.changedFiles).not.toContain(".patchworks.json.rej");
  });
});
