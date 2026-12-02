import { spawn } from "node:child_process";
import process from "node:process";

export type CommandResult = {
  stdout: string;
  stderr: string;
  code: number;
};

type RunOptions = {
  allowFailure?: boolean;
  input?: string;
  maxOutputBytes?: number;
};

export type GitRunner = (args: readonly string[], options?: RunOptions) => Promise<CommandResult>;

type GitProcessOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdin: "ignore" | { input: string | undefined };
  maxOutputBytes?: number;
};

type GitProcessResult = Omit<CommandResult, "code"> & {
  code: number | null;
  signal: NodeJS.Signals | null;
};

const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024 * 1024;

function displayArgument(argument: string): string {
  if (/^[A-Za-z0-9_./:@+=,-]+$/.test(argument)) {
    return argument;
  }

  return JSON.stringify(argument);
}

export function formatGitCommand(args: readonly string[]): string {
  return ["git", ...args.map(displayArgument)].join(" ");
}

export function runGitProcess(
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
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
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

export function createGitRunner(workspace: string): GitRunner {
  return async (args, options = {}) => {
    const { stdout, stderr, code, signal } = await runGitProcess(args, {
      cwd: workspace,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      stdin: { input: options.input },
      maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
    });
    const exitCode = code ?? 1;
    if (exitCode !== 0 && !options.allowFailure) {
      const detail = stderr.trim() || stdout.trim();
      const signalDetail = signal ? ` (signal ${signal})` : "";
      throw new Error(
        `${formatGitCommand(args)} failed with exit code ${exitCode}${signalDetail}${detail ? `\n${detail}` : ""}`,
      );
    }
    return { stdout, stderr, code: exitCode };
  };
}
