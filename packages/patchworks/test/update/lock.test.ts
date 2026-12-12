import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGitRunner } from "../../src/core/git.js";
import { beginUpdateTransaction } from "../../src/update/recovery.js";
import { git } from "./helpers.js";

vi.mock(import("node:fs/promises"), { spy: true });

describe("update lock ownership", () => {
  let project: string;
  let lock: string;
  const acquire = () => beginUpdateTransaction(project, createGitRunner(project));

  beforeEach(async () => {
    project = await fs.mkdtemp(join(tmpdir(), "patchworks-lock-"));
    await git(project, "init", "-q");
    lock = join(project, ".git", "patchworks.lock");
  });
  afterEach(async () => {
    await fs.rm(project, { recursive: true, force: true });
  });

  it("retries acquisition if the previous owner released between open and inspection", async () => {
    // The path disappeared after the exclusive open reported EEXIST.
    vi.mocked(fs.open).mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EEXIST" }));
    expect(await (await acquire()).release()).toEqual([]);
    await expect(fs.stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not remove the winner's fresh lock when a stale observation arrives late", async () => {
    await fs.writeFile(lock, "stale");
    await fs.utimes(lock, 1, 1);
    const stale = await fs.lstat(lock);
    const winner = await acquire();
    const token = await fs.readFile(lock, "utf8");
    // The second process's first stat started before the winner reclaimed the lock.
    vi.mocked(fs.lstat).mockResolvedValueOnce(stale);
    await expect(acquire()).rejects.toThrow("Another Patchworks update");
    expect(await fs.readFile(lock, "utf8")).toBe(token);
    expect(await winner.release()).toEqual([]);
    expect(await (await acquire()).release()).toEqual([]);
  });

  it("closes and removes an incomplete lock after a failed write so retry is immediate", async () => {
    const handle = await fs.open(lock, "wx", 0o600);
    vi.mocked(fs.open).mockResolvedValueOnce(handle);
    vi.spyOn(handle, "writeFile").mockRejectedValueOnce(new Error("cannot write lock"));
    await expect(acquire()).rejects.toThrow("cannot write lock");
    expect(handle.fd).toBe(-1);
    expect(await (await acquire()).release()).toEqual([]);
  });

  it("leaves a replacement lock intact when writing our own lock fails", async () => {
    const handle = await fs.open(lock, "wx", 0o600);
    vi.mocked(fs.open).mockResolvedValueOnce(handle);
    vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
      await fs.rename(lock, lock + ".old");
      await fs.writeFile(lock, "replacement");
      throw new Error("cannot write lock");
    });
    await expect(acquire()).rejects.toThrow("cannot write lock");
    expect(handle.fd).toBe(-1);
    expect(await fs.readFile(lock, "utf8")).toBe("replacement");
  });

  it("respects an active recovery and retries after an interrupted claim expires", async () => {
    await fs.writeFile(lock, "stale");
    await fs.utimes(lock, 1, 1);
    const claim = await fs.mkdtemp(lock + ".recover-");
    await expect(acquire()).rejects.toThrow("recovering the lock");
    expect(await fs.readFile(lock, "utf8")).toBe("stale");
    await fs.utimes(claim, 1, 1);
    expect(await (await acquire()).release()).toEqual([]);
    const entries = await fs.readdir(join(project, ".git"));
    expect(entries.filter((entry) => entry.startsWith("patchworks.lock"))).toEqual([
      basename(claim),
    ]);
  });
});
