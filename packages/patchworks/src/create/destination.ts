import { mkdir, mkdtemp, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";

import { isErrnoException, pathState } from "../core/filesystem.js";
import { hasControlCharacters } from "./repository-input.js";

type Destination = {
  destination: string;
  parentDirectory: string;
  destinationExisted: boolean;
};

export async function prepareDestination(
  destinationInput: string,
  cwd: string,
): Promise<Destination> {
  if (
    destinationInput.length === 0 ||
    destinationInput.trim().length === 0 ||
    hasControlCharacters(destinationInput)
  ) {
    throw new Error("Destination must be a non-empty directory path.");
  }

  const destination = path.resolve(cwd, destinationInput);
  if (destination === path.parse(destination).root) {
    throw new Error("The filesystem root cannot be used as a destination.");
  }
  const parentDirectory = path.dirname(destination);
  const parentState = await stat(parentDirectory).catch((error: unknown) => {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (!parentState?.isDirectory()) {
    throw new Error(`Destination parent '${parentDirectory}' does not exist.`);
  }
  const destinationExisted = await inspectDestination(destination);
  return { destination, parentDirectory, destinationExisted };
}

export async function createStagingDirectory(parentDirectory: string): Promise<string> {
  return mkdtemp(path.join(parentDirectory, ".patchworks-create-"));
}

async function inspectDestination(destination: string): Promise<boolean> {
  const state = await pathState(destination);
  if (!state) {
    return false;
  }
  if (state.isSymbolicLink() || !state.isDirectory()) {
    throw new Error(`Destination '${destination}' already exists.`);
  }
  if ((await readdir(destination)).length > 0) {
    throw new Error(`Destination '${destination}' already exists and is not empty.`);
  }
  return true;
}

export async function promoteRepository(
  stagingDirectory: string,
  { destination, destinationExisted }: Destination,
): Promise<void> {
  const currentState = await pathState(destination);
  if (destinationExisted) {
    if (
      !currentState ||
      currentState.isSymbolicLink() ||
      !currentState.isDirectory() ||
      (await readdir(destination)).length > 0
    ) {
      throw new Error(`Destination '${destination}' changed while creating it.`);
    }
    await rmdir(destination);
    try {
      await rename(stagingDirectory, destination);
    } catch (error) {
      await mkdir(destination).catch(() => undefined);
      throw error;
    }
    return;
  }

  if (currentState) {
    throw new Error(`Destination '${destination}' was created concurrently.`);
  }
  await rename(stagingDirectory, destination);
}

export async function removeStagingDirectory(
  stagingDirectory: string,
  error: unknown,
): Promise<void> {
  await rm(stagingDirectory, { force: true, recursive: true }).catch((cleanupError: unknown) => {
    const original = error instanceof Error ? error.message : String(error);
    const cleanup = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
    throw new Error(
      `${original}\n\nPatchworks also failed to remove the temporary repository:\n${cleanup}`,
      { cause: new AggregateError([error, cleanupError]) },
    );
  });
}
