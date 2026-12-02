import { lstat } from "node:fs/promises";

type PathState = Awaited<ReturnType<typeof lstat>> | null;

export function isErrnoException(error: unknown): error is Error & { code: string } {
  return error instanceof Error && "code" in error && typeof error.code === "string";
}

export async function pathState(filePath: string): Promise<PathState> {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}
