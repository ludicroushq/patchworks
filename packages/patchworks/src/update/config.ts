import { constants } from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import process from "node:process";
import { isErrnoException } from "../core/filesystem.js";

const MAX_CONFIG_BYTES = 1024 * 1024;

export type PatchworksConfig = {
  commit: string;
  template: {
    repository: string;
    branch?: string;
  };
  version?: string;
  [key: string]: unknown;
};

export type PatchworksConfigFile = {
  config: PatchworksConfig;
  path: string;
  mode: number;
  contents: Buffer;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateRepository(repository: string): void {
  if (
    repository.length === 0 ||
    repository.startsWith("-") ||
    repository.includes("\0") ||
    repository.includes("\r") ||
    repository.includes("\n")
  ) {
    throw new Error("template.repository is not a valid Git repository");
  }

  if (/^[A-Za-z][A-Za-z\d+.-]*:\/\//.test(repository)) {
    let parsed: URL;
    try {
      parsed = new URL(repository);
    } catch {
      throw new Error("template.repository is not a valid URL");
    }

    const isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
    if (parsed.password || (isHttp && parsed.username)) {
      throw new Error(
        "template.repository must not contain credentials; use a Git credential helper instead",
      );
    }

    if (parsed.search || parsed.hash) {
      throw new Error("template.repository must not contain a query string or fragment");
    }
  }
}

function assertPatchworksConfig(value: unknown): asserts value is PatchworksConfig {
  if (!isRecord(value)) {
    throw new Error(".patchworks.json must contain a JSON object");
  }

  const { commit, template, version } = value;
  if (typeof commit !== "string" || !/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(commit)) {
    throw new Error("commit must be a full 40- or 64-character Git object ID in .patchworks.json");
  }

  if (!isRecord(template)) {
    throw new Error("Missing template in patchworks config");
  }

  const { repository, branch } = template;
  if (typeof repository !== "string" || repository.length === 0) {
    throw new Error("Missing template.repository in patchworks config");
  }
  validateRepository(repository);

  if (branch !== undefined && (typeof branch !== "string" || !branch)) {
    throw new Error("template.branch must be a non-empty string when provided");
  }

  if (version !== undefined && typeof version !== "string") {
    throw new Error("version must be a string when provided");
  }
}

export function parsePatchworksConfig(raw: string): PatchworksConfig {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to parse .patchworks.json. Ensure it is valid JSON. ${detail}`, {
      cause: error,
    });
  }

  assertPatchworksConfig(value);
  return value;
}

export async function readPatchworksConfig(workspace: string): Promise<PatchworksConfigFile> {
  const configPath = path.join(workspace, ".patchworks.json");
  let fileStat;
  try {
    fileStat = await lstat(configPath);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      throw new Error(`.patchworks.json not found at ${configPath}. Cannot continue.`, {
        cause: error,
      });
    }
    throw error;
  }

  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new Error(
      `.patchworks.json must be a regular file inside the repository (symbolic links are not allowed)`,
    );
  }
  if (fileStat.size > MAX_CONFIG_BYTES) {
    throw new Error(`.patchworks.json exceeds the ${MAX_CONFIG_BYTES}-byte safety limit`);
  }

  const handle = await open(configPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const contents = await handle.readFile();
    return {
      config: parsePatchworksConfig(contents.toString("utf8")),
      path: configPath,
      mode: fileStat.mode & 0o777,
      contents,
    };
  } finally {
    await handle.close();
  }
}

export async function writePatchworksConfig(
  configPath: string,
  config: PatchworksConfig,
  mode: number,
  expected?: Buffer,
): Promise<Buffer> {
  const contents = Buffer.from(`${JSON.stringify(config, null, 2)}\n`);
  await replacePatchworksConfig(configPath, contents, mode, expected);
  return contents;
}

export async function replacePatchworksConfig(
  configPath: string,
  contents: Buffer,
  mode: number,
  expected?: Buffer,
): Promise<void> {
  const directory = path.dirname(configPath);
  const temporaryPath = path.join(directory, `.patchworks.json.tmp-${process.pid}-${randomUUID()}`);
  const handle = await open(temporaryPath, "wx", mode);

  try {
    try {
      await handle.writeFile(contents);
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }

    const current = await lstat(configPath);
    if (current.isSymbolicLink() || !current.isFile()) {
      throw new Error("Refusing to replace an unsafe .patchworks.json path");
    }
    if (expected) {
      const existing = await open(configPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        if (
          (current.mode & 0o777) !== mode ||
          current.size !== expected.length ||
          !(await existing.readFile()).equals(expected)
        ) {
          throw new Error(
            ".patchworks.json changed during the update. Preserving the newer version.",
          );
        }
      } finally {
        await existing.close();
      }
    }
    await rename(temporaryPath, configPath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}
