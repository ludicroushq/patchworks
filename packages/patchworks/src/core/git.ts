import { spawn } from "node:child_process";
import process from "node:process";
import { TextDecoder } from "node:util";

export type CommandResult = {
  stdout: string;
  stdoutBytes?: Buffer;
  stderr: string;
  code: number;
};

type RunOptions = {
  allowFailure?: boolean;
  indexFile?: string;
  input?: string | Buffer;
  maxOutputBytes?: number;
  output?: "buffer" | "paths";
};

export type GitRunner = (args: readonly string[], options?: RunOptions) => Promise<CommandResult>;

type GitProcessOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdin: "ignore" | { input: string | Buffer | undefined };
  maxOutputBytes?: number;
};

type GitProcessResult = {
  stdout: Buffer;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
};

const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024 * 1024;

export const DIFF_ARGS = [
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--ignore-submodules=none",
  "--submodule=short",
] as const;

function displayArgument(argument: string): string {
  if (/^[A-Za-z0-9_./:@+=,-]+$/.test(argument)) {
    return argument;
  }

  return JSON.stringify(argument);
}

export function formatGitCommand(args: readonly string[]): string {
  return ["git", ...args.map(displayArgument)].join(" ");
}

function spawnGit(
  args: readonly string[],
  { cwd, env, stdin, maxOutputBytes }: GitProcessOptions,
): Promise<GitProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      env,
      stdio: [stdin === "ignore" ? "ignore" : "pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let outputBytes = 0;
    let outputLimitError: Error | undefined;
    let inputError: Error | undefined;

    const collect = (chunks: Buffer[], chunk: Buffer) => {
      if (maxOutputBytes !== undefined) {
        if (outputLimitError) return;
        outputBytes += chunk.length;
        if (outputBytes > maxOutputBytes) {
          outputLimitError = new Error(
            `${formatGitCommand(args)} produced more than ${maxOutputBytes} bytes of output`,
          );
          child.kill("SIGTERM");
          return;
        }
      }
      chunks.push(chunk);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      collect(stdoutChunks, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      collect(stderrChunks, chunk);
    });
    child.on("error", reject);
    child.once("close", (code, signal) => {
      // Git can fail before consuming stdin. Keep its diagnostic in that case.
      const ioError = outputLimitError ?? (code === 0 ? inputError : undefined);
      if (ioError) {
        reject(ioError);
        return;
      }
      resolve({
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        code,
        signal,
      });
    });
    if (stdin !== "ignore" && child.stdin) {
      child.stdin.on("error", (error: Error) => {
        inputError = error;
      });
      child.stdin.end(stdin.input);
    }
  });
}

export async function runGitProcess(args: readonly string[], options: GitProcessOptions) {
  const { stdout, ...result } = await spawnGit(args, options);
  return { ...result, stdout: stdout.toString("utf8") };
}

function decodePaths(bytes: Buffer): string {
  try {
    // A leading BOM can be part of a filename. Never strip it or substitute invalid bytes.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (cause) {
    throw new Error("Git returned a path that is not valid UTF-8. Rename it before updating.", {
      cause,
    });
  }
}

export function createGitRunner(workspace: string): GitRunner {
  return async (args, options = {}) => {
    const { stdout, stderr, code, signal } = await spawnGit(args, {
      cwd: workspace,
      // GIT_DIFF_OPTS takes precedence over even an explicit --unified.
      env: {
        ...process.env,
        ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}),
        GIT_DIFF_OPTS: undefined,
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C",
      },
      stdin: { input: options.input },
      maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    });
    const exitCode = code ?? 1;
    if (signal || (exitCode !== 0 && !options.allowFailure)) {
      const detail = stderr.trim() || stdout.toString("utf8").trim();
      const signalDetail = signal ? ` (signal ${signal})` : "";
      throw new Error(
        `${formatGitCommand(args)} failed with exit code ${exitCode}${signalDetail}${detail ? `\n${detail}` : ""}`,
      );
    }
    if (options.output === "buffer") {
      return {
        stdoutBytes: stdout,
        get stdout() {
          return stdout.toString("utf8");
        },
        stderr,
        code: exitCode,
      };
    }
    return {
      stdout: options.output === "paths" ? decodePaths(stdout) : stdout.toString("utf8"),
      stderr,
      code: exitCode,
    };
  };
}
