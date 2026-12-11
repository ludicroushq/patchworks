import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGitRunner } from "../../src/core/git.js";
import { runPatchworksUpdate } from "../../src/update/index.js";
import { listStagedFiles } from "../../src/update/status.js";
import { commitAll, createBasicRepositories, git, writePatchworksConfig } from "./helpers.js";
import type { TestRepository } from "./helpers.js";

describe("Git update fidelity", () => {
  let repositories: TestRepository;

  beforeEach(async () => {
    repositories = await createBasicRepositories();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(repositories.root, { recursive: true, force: true });
  });

  async function setBaseline(upstream: string, downstream = upstream) {
    const { project, template } = repositories;
    await writeFile(path.join(template, "hello.txt"), upstream);
    const current = await commitAll(template, "set template baseline");
    await writeFile(path.join(project, "hello.txt"), downstream);
    await writePatchworksConfig(project, template, current);
    await commitAll(project, "set project baseline");
  }

  it("preserves non-UTF-8 text in tracked and added files", async () => {
    const { project, template } = repositories;
    const bytes = Buffer.from("café\n", "latin1");
    await writeFile(path.join(template, "hello.txt"), bytes);
    await writeFile(path.join(template, "added.txt"), bytes);
    await commitAll(template, "update Latin-1 text");

    const result = await runPatchworksUpdate({ workspace: project });
    expect(result).toMatchObject({ status: "updated", stagedFiles: [] });
    expect(await readFile(path.join(project, "hello.txt"))).toEqual(bytes);
    expect(await readFile(path.join(project, "added.txt"))).toEqual(bytes);
  });

  it("preserves non-UTF-8 text in the full patch and rejected hunks", async () => {
    const { project, template } = repositories;
    const bytes = Buffer.from("café\n", "latin1");
    await writeFile(path.join(template, "hello.txt"), bytes);
    const next = await commitAll(template, "update Latin-1 text");
    await writeFile(path.join(project, "hello.txt"), "customized\n");
    await commitAll(project, "edit the same line");

    const result = await runPatchworksUpdate({ workspace: project });
    expect(result.status).toBe("conflicts");
    const artifacts = path.join(project, ".patchworks-rejects", next);
    expect((await readFile(path.join(artifacts, "template.patch"))).includes(bytes)).toBe(true);
    expect((await readFile(path.join(artifacts, "files", "hello.txt.rej"))).includes(bytes)).toBe(
      true,
    );
    expect(await readFile(path.join(project, "hello.txt"), "utf8")).toBe("customized\n");
  });

  it("refuses invalid UTF-8 filenames before applying any changes", async () => {
    const { project, template } = repositories;
    const config = await readFile(path.join(project, ".patchworks.json"));
    const blob = await git(template, "rev-parse", "HEAD:hello.txt");
    // Write the path directly to the index so this also works on UTF-8-only filesystems.
    execFileSync("git", ["update-index", "-z", "--index-info"], {
      cwd: template,
      input: Buffer.from(`100644 ${blob}\tbad-\xff.txt\0`, "latin1"),
    });
    await git(template, "commit", "-m", "add a non-UTF-8 name");

    await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow("not valid UTF-8");
    expect(await readFile(path.join(project, ".patchworks.json"))).toEqual(config);
    expect(await git(project, "status", "--porcelain")).toBe("");
  });

  it("uses the correct nested path with custom diff prefixes and color enabled", async () => {
    const { project, template } = repositories;
    await git(project, "config", "diff.noprefix", "true");
    await git(project, "config", "color.ui", "always");
    await writeFile(path.join(project, ".gitignore"), "/child.txt\n");
    await commitAll(project, "ignore the top-level file");
    await writeFile(path.join(project, "child.txt"), "personal\n");
    await mkdir(path.join(template, "folder"));
    await writeFile(path.join(template, "folder", "child.txt"), "upstream\n");
    await commitAll(template, "add nested file");

    const result = await runPatchworksUpdate({ workspace: project });
    expect(result).toMatchObject({
      status: "updated",
      changedFiles: [".patchworks.json", "folder/child.txt"],
    });
    expect(await readFile(path.join(project, "folder", "child.txt"), "utf8")).toBe("upstream\n");
    expect(await readFile(path.join(project, "child.txt"), "utf8")).toBe("personal\n");
  });

  it.each(["diff.context", "GIT_DIFF_OPTS", "diff.external", "textconv"])(
    "produces an applicable patch despite %s",
    async (setting) => {
      const { project, template } = repositories;
      await setBaseline("one\ntwo\nthree\n");
      if (setting === "GIT_DIFF_OPTS") {
        vi.stubEnv(setting, "--unified=0");
      } else if (setting === "textconv") {
        await writeFile(path.join(project, ".git", "info", "attributes"), "*.txt diff=pretty\n");
        await git(project, "config", "diff.pretty.textconv", "wc -c");
      } else {
        await git(project, "config", setting, setting === "diff.context" ? "0" : "false");
      }
      const updated = "one\nTWO\nthree\n";
      await writeFile(path.join(template, "hello.txt"), updated);
      await commitAll(template, "edit the middle line");

      const result = await runPatchworksUpdate({ workspace: project });
      expect(result.status).toBe("updated");
      expect(await readFile(path.join(project, "hello.txt"), "utf8")).toBe(updated);
    },
  );

  it("rejects whitespace differences in context even with apply.ignoreWhitespace enabled", async () => {
    const { project, template } = repositories;
    const downstream = "one  two\nthree\nfour\n";
    await setBaseline("one two\nthree\nfour\n", downstream);
    await git(project, "config", "apply.ignoreWhitespace", "change");
    await writeFile(path.join(template, "hello.txt"), "one two\nTHREE\nfour\n");
    await commitAll(template, "edit a line beside customized context");

    const result = await runPatchworksUpdate({ workspace: project });
    expect(result.status).toBe("conflicts");
    expect(await readFile(path.join(project, "hello.txt"), "utf8")).toBe(downstream);
  });

  it("reports both endpoints when a workflow moves outside the workflow directory", async () => {
    const { project, template } = repositories;
    const workflow = ".github/workflows/ci.yml";
    await mkdir(path.dirname(path.join(template, workflow)), { recursive: true });
    await writeFile(path.join(template, workflow), "name: CI\n");
    await commitAll(template, "add workflow");
    await runPatchworksUpdate({ workspace: project });
    await commitAll(project, "apply workflow");
    await git(template, "mv", workflow, "retired.txt");
    await commitAll(template, "retire workflow");

    const result = await runPatchworksUpdate({ workspace: project });
    expect(result).toMatchObject({ status: "updated", workflowChanges: true, stagedFiles: [] });
    const changed = [workflow, ".patchworks.json", "retired.txt"];
    expect(result.changedFiles).toEqual(changed);
    await git(project, "add", "-A");
    expect(await listStagedFiles(createGitRunner(project))).toEqual(changed);
  });

  it("checks, stages and reports gitlink updates even with hidden or log-style submodules", async () => {
    const { firstCommit, project, template } = repositories;
    await git(template, "update-index", "--add", "--cacheinfo", `160000,${firstCommit},sub`);
    await git(template, "commit", "-m", "add dependency");
    const pointer = await git(template, "rev-parse", "HEAD");
    await runPatchworksUpdate({ workspace: project });
    await commitAll(project, "apply the initial dependency");
    await git(project, "config", "diff.ignoreSubmodules", "all");
    await git(project, "config", "diff.submodule", "log");
    await git(template, "update-index", "--cacheinfo", `160000,${pointer},sub`);
    await git(template, "commit", "-m", "advance dependency");

    await git(project, "update-index", "--cacheinfo", `160000,${pointer},sub`);
    await expect(runPatchworksUpdate({ workspace: project })).rejects.toThrow(
      "Working tree is not clean",
    );
    await git(project, "update-index", "--cacheinfo", `160000,${firstCommit},sub`);

    const result = await runPatchworksUpdate({ workspace: project });
    expect(result).toMatchObject({
      status: "updated",
      changedFiles: [".patchworks.json", "sub"],
      stagedFiles: ["sub"],
    });
    expect(await git(project, "rev-parse", ":sub")).toBe(pointer);
  });
});
