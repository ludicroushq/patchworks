import { rejects } from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { verifyComposite } from "./composite/index.js";

type PackageJson = {
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
  main?: string;
  module?: string;
  name: string;
  private?: boolean;
  types?: string;
  version: string;
};

type PackResult = {
  filename: string;
  files: Array<{ path: string }>;
  name: string;
  version: string;
};

type PublishedPackage = {
  directory: string;
  manifest: PackageJson;
  tarball?: string;
};

const repositoryRoot = resolve(dirname(import.meta.filename), "..");
const packagesRoot = join(repositoryRoot, "packages");

function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every((entry) => typeof entry === "string");
}

function isPackageManifest(value: unknown): value is PackageJson {
  if (!isObject(value)) return false;
  const {
    name,
    version,
    private: isPrivate,
    bin,
    dependencies,
    main: mainEntry,
    module,
    types,
  } = value;
  return (
    typeof name === "string" &&
    typeof version === "string" &&
    (isPrivate === undefined || typeof isPrivate === "boolean") &&
    (bin === undefined || isStringRecord(bin)) &&
    (dependencies === undefined || isStringRecord(dependencies)) &&
    [mainEntry, module, types].every((entry) => entry === undefined || typeof entry === "string")
  );
}

function parseManifest(text: string, label: string): PackageJson {
  const value: unknown = JSON.parse(text);
  invariant(isPackageManifest(value), `Invalid package manifest: ${label}`);
  return value;
}

function isPackResult(value: unknown): value is PackResult {
  if (!isObject(value)) return false;
  const { filename, name, version, files } = value;
  return (
    typeof filename === "string" &&
    basename(filename) === filename &&
    typeof name === "string" &&
    typeof version === "string" &&
    Array.isArray(files) &&
    files.every((file: unknown) => isObject(file) && typeof file["path"] === "string")
  );
}

async function verifyReport(file: string, status: string, commit: string): Promise<void> {
  const report: unknown = JSON.parse(await readFile(file, "utf8"));
  invariant(
    isObject(report) && report["status"] === status && report["nextCommit"] === commit,
    `Packed CLI did not report ${status} at ${commit}`,
  );
}

async function run(
  command: string[],
  cwd: string,
  env = process.env,
): Promise<{ stderr: string; stdout: string }> {
  const child = Bun.spawn(command, {
    cwd,
    env,
    stderr: "pipe",
    stdout: "pipe",
  });
  const [exitCode, stderr, stdout] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    new Response(child.stdout).text(),
  ]);

  if (exitCode !== 0) {
    const output = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
    throw new Error(`Command failed (${exitCode}): ${command.join(" ")}\n${output}`);
  }

  return { stderr, stdout };
}

async function discoverPackages(): Promise<PublishedPackage[]> {
  const directories = await readdir(packagesRoot, { withFileTypes: true });
  const packages = await Promise.all(
    directories
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const directory = join(packagesRoot, entry.name);
        const file = join(directory, "package.json");
        const manifest = parseManifest(await readFile(file, "utf8"), file);
        return { directory, manifest };
      }),
  );

  return packages
    .filter(({ manifest }) => !manifest.private)
    .sort((left, right) => left.manifest.name.localeCompare(right.manifest.name));
}

function validateSourceManifest(manifest: PackageJson) {
  invariant(manifest.name, "Every publishable package must have a name");
  invariant(manifest.version, `${manifest.name} must have an explicit version`);
  invariant(
    !JSON.stringify(manifest).includes('"workspace:'),
    `${manifest.name} contains a workspace dependency that npm would publish verbatim`,
  );
  invariant(manifest.bin?.["patchworks"], `${manifest.name} must publish the patchworks binary`);
}

async function packPackage(packageInfo: PublishedPackage, tarballDirectory: string) {
  const { stdout } = await run(
    [
      "npm",
      "pack",
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      tarballDirectory,
      packageInfo.directory,
    ],
    repositoryRoot,
  );
  const data: unknown = JSON.parse(stdout);
  const result: unknown = Array.isArray(data) && data.length === 1 ? data[0] : undefined;
  invariant(
    isPackResult(result),
    `npm pack returned invalid metadata for ${packageInfo.manifest.name}`,
  );
  invariant(result.name === packageInfo.manifest.name, `Packed unexpected package ${result.name}`);
  invariant(
    result.version === packageInfo.manifest.version,
    `${result.name} packed ${result.version}; expected ${packageInfo.manifest.version}`,
  );

  const packedFiles = new Set(result.files.map(({ path }) => path));
  const requiredFiles = new Set(["LICENSE", "README.md", "package.json"]);
  for (const target of [
    packageInfo.manifest.main,
    packageInfo.manifest.module,
    packageInfo.manifest.types,
    ...Object.values(packageInfo.manifest.bin ?? {}),
  ]) {
    if (target?.startsWith("./")) {
      requiredFiles.add(target.slice(2));
    }
  }
  for (const file of requiredFiles) {
    invariant(packedFiles.has(file), `${packageInfo.manifest.name} tarball is missing ${file}`);
  }

  const tarball = join(tarballDirectory, result.filename);
  const { stdout: packedManifestText } = await run(
    ["tar", "-xOf", tarball, "package/package.json"],
    repositoryRoot,
  );
  const packedManifest = parseManifest(packedManifestText, tarball);
  invariant(
    JSON.stringify(packedManifest.dependencies ?? {}) ===
      JSON.stringify(packageInfo.manifest.dependencies ?? {}),
    `${packageInfo.manifest.name} tarball changed dependencies while packing`,
  );

  packageInfo.tarball = tarball;
}

async function verifyCreateAndUpdate(executable: string, directory: string) {
  const template = join(directory, "template");
  const project = join(directory, "project");
  const report = join(directory, "update.json");
  const sample = join(template, "sample.txt");
  await mkdir(template);

  const git = async (cwd: string, ...args: string[]) =>
    (await run(["git", ...args], cwd)).stdout.trim();
  await git(template, "init", "--initial-branch=main");
  await git(template, "config", "user.name", "Patchworks Smoke Test");
  await git(template, "config", "user.email", "smoke@patchworks.invalid");
  await git(template, "config", "commit.gpgsign", "false");
  await git(template, "config", "core.hooksPath", "/dev/null");
  await writeFile(sample, "version one\n");
  await git(template, "add", "sample.txt");
  await git(template, "commit", "-m", "Initial template");
  const templateTree = await git(template, "rev-parse", "HEAD^{tree}");

  // The fixture supplies commit identity even when the developer has no global Git config.
  await run([executable, "create", "../template", "../project"], template);
  const initialHead = await git(project, "rev-parse", "HEAD");
  invariant(
    (await git(project, "rev-parse", "HEAD^1^{tree}")) === templateTree,
    "Packed CLI create did not preserve the template tree",
  );

  const bytes = Buffer.from("café\n", "latin1");
  await mkdir(join(template, "folder"));
  await writeFile(join(template, "folder", "note.txt"), bytes);
  await git(template, "add", "folder/note.txt");
  await git(project, "config", "diff.noprefix", "true");
  await git(project, "config", "color.ui", "always");
  await writeFile(sample, "version two\n");
  await git(template, "commit", "-am", "Update the template");
  const nextCommit = await git(template, "rev-parse", "HEAD");
  const update = () =>
    run([executable, "update", "--report", report], project, {
      ...process.env,
      GITHUB_WORKSPACE: project,
    });
  await update();
  await verifyReport(report, "updated", nextCommit);
  invariant(
    (await readFile(join(project, "folder", "note.txt"))).equals(bytes),
    "Packed CLI changed the bytes or path of a non-UTF-8 file",
  );
  invariant(
    (await readFile(join(project, "sample.txt"), "utf8")) === "version two\n",
    "Packed CLI update did not apply the template diff",
  );
  invariant(
    (await git(project, "diff", "--cached", "--name-only")) === "",
    "Packed CLI update unexpectedly staged files",
  );
  invariant(
    (await git(project, "rev-parse", "HEAD")) === initialHead,
    "Packed CLI update unexpectedly committed files",
  );
  const preparedDiff = await git(project, "diff");
  await rejects(update, /Working tree is not clean/);
  invariant(
    (await git(project, "diff")) === preparedDiff,
    "A dirty-tree rerun changed the prepared update",
  );

  await git(project, "add", "--", "sample.txt", ".patchworks.json", "folder/note.txt");
  const commitProject = (message: string) =>
    git(
      project,
      "-c",
      "user.name=Patchworks Smoke Test",
      "-c",
      "user.email=smoke@patchworks.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-am",
      message,
    );
  await commitProject("Review prepared update");
  await update();
  await verifyReport(report, "up-to-date", nextCommit);
  invariant(
    (await git(project, "status", "--porcelain")) === "",
    "Packed CLI rerun changed the worktree",
  );
  invariant(
    (await git(project, "for-each-ref", "refs/patchworks")) === "",
    "Packed CLI left temporary template refs behind",
  );

  await writeFile(sample, bytes);
  await git(template, "commit", "-am", "Edit the same template line");
  const conflict = await git(template, "rev-parse", "HEAD");
  await writeFile(join(project, "sample.txt"), "local edit\n");
  await commitProject("Customize the same line");
  await update();
  await verifyReport(report, "conflicts", conflict);
  const rejectDirectory = join(project, ".patchworks-rejects", conflict);
  invariant(
    (await readFile(join(rejectDirectory, "template.patch"))).includes(bytes) &&
      (await readFile(join(rejectDirectory, "files", "sample.txt.rej"))).includes(bytes) &&
      (await readFile(join(project, "sample.txt"), "utf8")) === "local edit\n",
    "Packed CLI lost the local line or rejected template bytes",
  );
}

async function verifyConsumer(
  manager: "bun" | "npm",
  directory: string,
  packageInfo: PublishedPackage,
) {
  invariant(packageInfo.tarball, "Package must be packed before verification");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "package.json"),
    `${JSON.stringify(
      {
        name: `patchworks-${manager}-artifact-smoke`,
        private: true,
        version: "0.0.0",
        dependencies: {
          patchworks: `file:${packageInfo.tarball}`,
        },
      },
      null,
      2,
    )}\n`,
  );

  const installCommand =
    manager === "npm"
      ? ["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund"]
      : // A mise shim resolved from the temporary consumer has no project pins.
        [process.execPath, "install", "--ignore-scripts"];
  await run(installCommand, directory);

  const executable = join(directory, "node_modules", ".bin", "patchworks");
  const version = await run([executable, "--version"], directory);
  invariant(
    version.stdout.includes(packageInfo.manifest.version),
    `${manager} smoke test returned an unexpected version: ${version.stdout.trim()}`,
  );
  await run([executable, "--help"], directory);
  await run(["node", "--input-type=commonjs", "--eval", "require('patchworks')"], directory);
  await run(["node", "--input-type=module", "--eval", "import('patchworks')"], directory);
  await verifyCreateAndUpdate(executable, directory);
}

async function main() {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "patchworks-package-"));
  const keepTemporaryFiles = process.env["KEEP_PACKAGE_SMOKE_TEMP"] === "1";

  try {
    const packages = await discoverPackages();
    invariant(packages.length === 1, `Expected one publishable package; found ${packages.length}`);
    const packageInfo = packages[0];
    invariant(packageInfo, "No publishable package was found");
    validateSourceManifest(packageInfo.manifest);

    const tarballDirectory = join(temporaryRoot, "tarballs");
    await mkdir(tarballDirectory);
    await packPackage(packageInfo, tarballDirectory);
    console.log(
      `Packed ${packageInfo.manifest.name}@${packageInfo.manifest.version} (${basename(packageInfo.tarball ?? "")})`,
    );

    for (const manager of ["npm", "bun"] as const) {
      await verifyConsumer(manager, join(temporaryRoot, `${manager}-consumer`), packageInfo);
      console.log(`Verified clean ${manager} install and CLI execution.`);
    }
    if (!process.argv.includes("--cli-only")) {
      invariant(packageInfo.tarball, "Package must be packed before Action verification");
      await verifyComposite(repositoryRoot, packageInfo.tarball, join(temporaryRoot, "composite"));
    }
  } finally {
    if (keepTemporaryFiles) {
      console.log(`Kept package smoke files at ${temporaryRoot}`);
    } else {
      await rm(temporaryRoot, { force: true, recursive: true });
    }
  }
}

await main();
