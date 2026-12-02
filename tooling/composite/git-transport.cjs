#!/usr/bin/env node

const { spawnSync } = require("node:child_process");
const { appendFileSync } = require("node:fs");

const args = process.argv.slice(2);
const {
  PATCHWORKS_FIXTURE_GIT: git,
  PATCHWORKS_FIXTURE_ORIGIN: origin,
  PATCHWORKS_FIXTURE_REMOTE: remote,
  PATCHWORKS_FIXTURE_COMPETITOR: competitor,
  PATCHWORKS_FIXTURE_REF: ref,
  PATCHWORKS_FIXTURE_TRANSPORT_LOG: log,
} = process.env;

if (!git || !origin) throw new Error("Missing fixture Git executable or origin");

// Every other Git invocation runs unchanged, with network Git protocols disabled.
/** @type {NodeJS.ProcessEnv} */
const env = { ...process.env, GIT_ALLOW_PROTOCOL: "file" };
const command = args[0];
const targetIndex = args.indexOf(origin);
if ((command === "push" || command === "ls-remote") && targetIndex !== -1) {
  if (targetIndex === 0 || args.lastIndexOf(origin) !== targetIndex || !remote || !log) {
    throw new Error("Invalid fixture Git transport arguments");
  }
  args[targetIndex] = remote;

  if (command === "push" && competitor) {
    if (!ref) throw new Error("Missing fixture Git ref for competing push");
    // An ordinary push lands after the publisher's reads and before its real leased push.
    const result = spawnSync(git, ["-C", competitor, "push", remote, `HEAD:${ref}`], {
      env: {
        PATH: env.PATH,
        HOME: env.HOME,
        LANG: env.LANG,
        GIT_ALLOW_PROTOCOL: "file",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    if (result.status !== 0) {
      throw new Error(`Fixture competing push failed: ${String(result.error ?? result.stderr)}`);
    }
    appendFileSync(log, `${JSON.stringify({ command: "competing push", code: result.status })}\n`);
  }
  const result = spawnSync(git, args, { env });
  if (result.error) throw result.error;
  appendFileSync(
    log,
    `${JSON.stringify({
      command,
      code: result.status,
      args,
      stderr: result.stderr.toString(),
    })}\n`,
  );
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.status ?? 1;
} else {
  const result = spawnSync(git, args, { env, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
