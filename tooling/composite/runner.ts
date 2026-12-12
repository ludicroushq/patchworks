import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";
import assert from "node:assert/strict";
import { isRecord } from "./validation";

export const repository = "fixtures/patchworks-project";
export const serverUrl = "https://patchworks-fixture.invalid";
const originUrl = `${serverUrl}/${repository}.git`;
export const branch = "patchworks/update";
export const base = "main";
export const defaultToken = "fixture-default-token";
export const customToken = "fixture-custom-token";

type Scalars = Record<string, string | boolean | number>;
type Outputs = Record<string, string>;
type Step = {
  name: string;
  id?: string;
  if?: string;
  uses?: string;
  with?: Scalars;
  env?: Scalars;
  run?: string;
  shell?: string;
  "working-directory"?: string;
};
type Action = {
  inputs: Record<string, { default?: string }>;
  outputs: Record<string, { value: string }>;
  runs: { using: "composite"; steps: Step[] };
};

function isRecordOf<T>(
  value: unknown,
  isEntry: (entry: unknown) => entry is T,
): value is Record<string, T> {
  return isRecord(value) && Object.values(value).every(isEntry);
}

function isInput(value: unknown): value is Action["inputs"][string] {
  return isRecord(value) && (!("default" in value) || typeof value["default"] === "string");
}

function isOutput(value: unknown): value is Action["outputs"][string] {
  return isRecord(value) && typeof value["value"] === "string";
}

function isScalars(value: unknown): value is Scalars {
  return isRecordOf(
    value,
    (item) => typeof item === "string" || typeof item === "boolean" || typeof item === "number",
  );
}

function isStep(value: unknown): value is Step {
  return (
    isRecord(value) &&
    typeof value["name"] === "string" &&
    ["id", "if", "uses", "run", "shell", "working-directory"].every(
      (key) => !(key in value) || typeof value[key] === "string",
    ) &&
    (!("with" in value) || isScalars(value["with"])) &&
    (!("env" in value) || isScalars(value["env"]))
  );
}

export function parseAction(source: string): Action {
  const action: unknown = Bun.YAML.parse(source);
  assert.ok(isRecord(action), "Expected an Action definition");
  const { inputs, outputs, runs } = action;
  assert.ok(isRecordOf(inputs, isInput), "Invalid composite Action inputs");
  assert.ok(isRecordOf(outputs, isOutput), "Invalid composite Action outputs");
  assert.ok(isRecord(runs), "Expected a composite Action");
  const { steps, using } = runs;
  assert.ok(using === "composite", "Expected a composite Action");
  assert.ok(Array.isArray(steps) && steps.every(isStep), "Invalid composite Action steps");
  return { inputs, outputs, runs: { using, steps } };
}

export async function run(command: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const child = Bun.spawn(command, { cwd, env, stderr: "pipe", stdout: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

export async function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  const { code, stdout, stderr } = await run(["git", ...args], cwd, env);
  assert.equal(code, 0, `git ${args.join(" ")} failed: ${stderr}`);
  return stdout.trimEnd();
}

export async function createEnvironment(root: string): Promise<NodeJS.ProcessEnv> {
  const realGit = Bun.which("git");
  assert.ok(realGit, "Composite fixture requires Git");
  const bin = join(root, "bin");
  const home = join(root, "home");
  const temp = join(root, "temp");
  await Promise.all([bin, home, temp].map((directory) => mkdir(directory, { recursive: true })));
  const shim = join(bin, "git");
  await copyFile(join(import.meta.dir, "git-transport.cjs"), shim);
  await chmod(shim, 0o755);

  return {
    PATH: `${bin}:${process.env["PATH"] ?? ""}`,
    HOME: home,
    TMPDIR: temp,
    LANG: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
    GITHUB_ACTIONS: "true",
    GITHUB_TOKEN: defaultToken,
    npm_config_cache: join(root, "npm-cache"),
    PATCHWORKS_FIXTURE_GIT: realGit,
    PATCHWORKS_FIXTURE_ORIGIN: originUrl,
  };
}

function evaluate(expression: string, context: object): data.ExpressionData {
  const { tokens } = new Lexer(expression).lex();
  const tree = new Parser(tokens, Object.keys(context), []).parse();
  const dictionary: unknown = JSON.parse(JSON.stringify(context), data.reviver);
  assert.ok(dictionary instanceof data.Dictionary, "Expected an Actions expression dictionary");
  return new Evaluator(tree, dictionary).evaluate();
}

function expand(template: string, context: object): string {
  return template.replace(/\$\{\{(.*?)\}\}/gs, (_, expression: string) =>
    evaluate(expression.trim(), context).coerceString(),
  );
}

function expandScalars(values: Scalars | undefined, context: object): Outputs {
  return Object.fromEntries(
    Object.entries(values ?? {}).map(([key, value]) => [key, expand(String(value), context)]),
  );
}

function readOutputs(text: string): Outputs {
  const outputs: Outputs = {};
  const lines = text.split(/\r?\n/);
  while (lines.length > 0) {
    const line = lines.shift();
    if (!line) continue;
    const multiline = /^([\w-]+)<<(.+)$/.exec(line);
    if (multiline) {
      const [, name, delimiter] = multiline;
      const end = lines.indexOf(delimiter ?? "");
      assert.ok(name && end !== -1, `Unterminated GITHUB_OUTPUT entry: ${line}`);
      outputs[name] = lines.splice(0, end).join("\n");
      lines.shift();
      continue;
    }
    const literal = /^([\w-]+)=(.*)$/.exec(line);
    assert.ok(literal?.[1], `Invalid GITHUB_OUTPUT entry: ${line}`);
    outputs[literal[1]] = literal[2] ?? "";
  }
  return outputs;
}

export async function runComposite(
  action: Action,
  repositoryRoot: string,
  tarball: string,
  options: {
    directory: string;
    afterUpdateFiles: Record<string, string>;
    checkoutFiles: Record<string, string>;
    populatedGitlink: { path: string; repository: string } | undefined;
    remote: string;
    apiUrl: string;
    token: string;
    env: NodeJS.ProcessEnv;
  },
) {
  const { directory, env } = options;
  const workspace = join(directory, "workspace");
  const summaryFile = join(directory, "summary.md");
  await mkdir(workspace, { recursive: true });
  await writeFile(summaryFile, "");

  const steps: Record<string, { outputs: Outputs }> = {};
  const context = {
    inputs: {
      ...Object.fromEntries(
        Object.entries(action.inputs).map(([name, input]) => [name, input.default ?? ""]),
      ),
      "patchworks-package": `file:${tarball}`,
      token: options.token === defaultToken ? "" : options.token,
      committer: "Fixture Committer <committer@patchworks.invalid>",
    },
    github: {
      action_path: repositoryRoot,
      api_url: options.apiUrl,
      server_url: serverUrl,
      workspace,
      repository,
      token: defaultToken,
      actor: "fixture-actor",
      actor_id: "42",
      event: { repository: { default_branch: base } },
    },
    env: { GITHUB_TOKEN: env["GITHUB_TOKEN"] },
    steps,
  };

  const executed: string[] = [];
  let failure: { step: string; stdout: string; stderr: string } | undefined;
  for (const [index, step] of action.runs.steps.entries()) {
    if (step.if) {
      const expression = step.if
        .trim()
        .replace(/^\$\{\{(.*)\}\}$/s, "$1")
        .trim();
      if (evaluate(`!!(${expression})`, context).coerceString() !== "true") continue;
    }
    const stepName = step.id ?? step.uses?.split("@")[0] ?? step.name;
    executed.push(stepName);
    const inputs = expandScalars(step.with, context);
    if (step.uses) {
      if (step.uses.startsWith("actions/setup-node@")) {
        const { code, stdout } = await run(["node", "--version"], workspace, env);
        assert.equal(code, 0, "Failed to resolve the fixture's Node.js version");
        // The Action pin is checked against mise. Allow newer local patches of that major.
        assert.equal(stdout.trim().split(".")[0], `v${inputs["node-version"]?.split(".")[0]}`);
      } else if (step.uses.startsWith("actions/checkout@")) {
        assert.equal(inputs["fetch-depth"], "0", "Checkout fixture clones full history");
        assert.equal(
          inputs["persist-credentials"],
          "false",
          "Checkout fixture saves no credentials",
        );
        const { token, ref } = inputs;
        assert.equal(token, options.token);
        assert.ok(ref, "Composite checkout needs a base branch");
        await git(workspace, env, "clone", "--no-local", "--branch", ref, options.remote, ".");
        await git(workspace, env, "remote", "set-url", "origin", originUrl);
        if (options.populatedGitlink) {
          const { repository: dependency, path } = options.populatedGitlink;
          await git(workspace, env, "clone", "--no-local", dependency, path);
        }
        await Promise.all(
          Object.entries(options.checkoutFiles).map(([path, contents]) =>
            writeFile(join(workspace, path), contents),
          ),
        );
      } else {
        assert.fail(`Unsupported external composite step: ${step.uses}`);
      }
      continue;
    }

    assert.equal(step.shell, "bash");
    assert.ok(step.run, `Missing shell script for ${stepName}`);
    const outputFile = join(directory, `output-${index}`);
    const scriptFile = join(directory, `step-${index}.sh`);
    const cwd = resolve(workspace, expand(step["working-directory"] ?? ".", context));
    await writeFile(outputFile, "");
    await writeFile(scriptFile, expand(step.run, context));
    const result = await run(
      ["bash", "--noprofile", "--norc", "-eo", "pipefail", scriptFile],
      cwd,
      {
        ...env,
        ...expandScalars(step.env, context),
        GITHUB_ACTION_PATH: repositoryRoot,
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile,
        GITHUB_WORKSPACE: workspace,
      },
    );
    if (step.id === "update" && result.code === 0) {
      await Promise.all(
        Object.entries(options.afterUpdateFiles).map(([path, contents]) =>
          writeFile(join(workspace, path), contents),
        ),
      );
    }
    if (step.id) {
      steps[step.id] = { outputs: readOutputs(await readFile(outputFile, "utf8")) };
    }
    if (result.code !== 0) {
      failure = { step: stepName, stdout: result.stdout, stderr: result.stderr };
      break;
    }
  }

  return {
    executed,
    failure,
    outputs: expandScalars(
      Object.fromEntries(
        Object.entries(action.outputs).map(([name, output]) => [name, output.value]),
      ),
      context,
    ),
    summary: await readFile(summaryFile, "utf8"),
    workspace,
  };
}
