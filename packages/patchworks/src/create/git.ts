import { spawn } from "node:child_process";

import { hasControlCharacters } from "./repository-input.js";

const unsafeGitEnvKeys = new Set(["EDITOR", "PAGER", "PREFIX", "SSH_ASKPASS"]);

type GitOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
};

type GitIdentity = {
  email: string;
  name: string;
};

class GitCommandError extends Error {
  readonly code: number | null;

  constructor(args: string[], code: number | null, stderr: string) {
    const detail = stderr.trim();
    super(
      `git ${args.join(" ")} failed${code === null ? "" : ` with exit code ${code}`}${
        detail.length === 0 ? "" : `:\n${detail}`
      }`,
    );
    this.name = "GitCommandError";
    this.code = code;
  }
}

export async function runGit(args: string[], options: GitOptions): Promise<string> {
  return await new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve(stdout.trimEnd());
        return;
      }
      reject(new GitCommandError(args, code, stderr));
    });
  });
}

function githubActionsIdentity(env: NodeJS.ProcessEnv): GitIdentity | undefined {
  if (env.GITHUB_ACTIONS !== "true") {
    return undefined;
  }

  const actor = env.GITHUB_ACTOR;
  if (!actor || !/^[A-Za-z0-9-]+(?:\[bot\])?$/.test(actor)) {
    throw new Error(
      "GITHUB_ACTOR is missing or invalid; Patchworks cannot create attributed commits in GitHub Actions.",
    );
  }

  const actorId = env.GITHUB_ACTOR_ID;
  if (actorId !== undefined && !/^\d+$/.test(actorId)) {
    throw new Error(
      "GITHUB_ACTOR_ID must be numeric when provided; Patchworks will not create a misleading noreply identity.",
    );
  }

  return {
    email: actorId
      ? `${actorId}+${actor}@users.noreply.github.com`
      : `${actor}@users.noreply.github.com`,
    name: actor,
  };
}

function sanitizedGitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitizedEnv = { ...env };

  for (const key of Object.keys(sanitizedEnv)) {
    const normalizedKey = key.toUpperCase();
    if (normalizedKey.startsWith("GIT_") || unsafeGitEnvKeys.has(normalizedKey)) {
      delete sanitizedEnv[key];
    }
  }

  return sanitizedEnv;
}

function validateIdentityValue(key: "user.email" | "user.name", value: string): string {
  const normalizedValue = value.trim();
  if (
    normalizedValue.length === 0 ||
    hasControlCharacters(normalizedValue) ||
    /[<>]/.test(normalizedValue)
  ) {
    throw new Error(
      `Git ${key} contains characters that cannot be used safely for commit attribution.`,
    );
  }
  return normalizedValue;
}

async function configuredGitValue(
  key: "user.email" | "user.name",
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    const value = await runGit(["config", "--get", key], { cwd, env });
    return value.trim().length > 0 ? validateIdentityValue(key, value) : undefined;
  } catch (error) {
    if (error instanceof GitCommandError && error.code === 1) {
      return undefined;
    }
    throw error;
  }
}

async function resolveCommitIdentity(cwd: string, env: NodeJS.ProcessEnv): Promise<GitIdentity> {
  const actionsIdentity = githubActionsIdentity(env);
  if (actionsIdentity) {
    return actionsIdentity;
  }

  const [name, email] = await Promise.all([
    configuredGitValue("user.name", cwd, env),
    configuredGitValue("user.email", cwd, env),
  ]);
  const missing = [...(name ? [] : ["user.name"]), ...(email ? [] : ["user.email"])];
  if (!name || !email) {
    throw new Error(
      `Git user identity is not configured (missing ${missing.join(" and ")}). Configure both values before running patchworks create:\n` +
        '  git config --global user.name "Your Name"\n' +
        '  git config --global user.email "you@example.com"',
    );
  }

  return { email, name };
}

/** Build an isolated commit environment without inheriting Git hooks or overrides. */
export async function createPatchworksCommitEnv(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  const commitEnv = sanitizedGitEnvironment(env);
  const identity = await resolveCommitIdentity(cwd, commitEnv);

  return {
    ...commitEnv,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_AUTHOR_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
  };
}
