/**
 * Builds, checks and publishes the package to npm.
 *
 * Usage: `npm run release`, or `npm run release -- --dry-run` to do everything
 * except the upload. Other arguments (`--otp`, `--tag`, ...) go to `npm publish`.
 *
 * Every step is started from here, not from npm hooks (`prepack`,
 * `prepublishOnly`), because npm skips hooks when `ignore-scripts` is `true`.
 *
 * `package.json` is marked `"private": true` so that a plain `npm publish`
 * always fails. This script publishes the unpacked and checked package, after
 * removing that flag from its copy of `package.json`.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertDistUpToDate, ROOT } from "./check-dist.js";

/** Path of npm's own script, set by `npm run`. Avoids `npm.cmd` issues on Windows. */
const npmCli = process.env.npm_execpath;

/** Runs an npm command from the repository root; throws if it fails. */
function npm(...args: string[]): void {
  if (npmCli === undefined) {
    throw new Error("Start this script with `npm run release`.");
  }
  execFileSync(process.execPath, [npmCli, ...args], { cwd: ROOT, stdio: "inherit" });
}

/** Refuses to publish code that is not committed, so a version always matches a commit. */
function assertCleanWorkingTree(): void {
  const status = execFileSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" });

  if (status !== "") {
    throw new Error(`Commit or stash your changes before a release:\n${status}`);
  }
}

/** Loads both entry points of the unpacked package in new processes. */
function assertPackageLoads(packageDirectory: string): void {
  const check = 'if (typeof pocketDb !== "function") throw new Error("pocketDb is not exported");';
  const options = { cwd: packageDirectory, stdio: "inherit" } as const;

  execFileSync(
    process.execPath,
    ["--input-type=module", "-e", `import { pocketDb } from "./dist/index.js"; ${check}`],
    options
  );
  execFileSync(
    process.execPath,
    ["--input-type=commonjs", "-e", `const { pocketDb } = require("./dist/cjs/index.js"); ${check}`],
    options
  );
}

/** Removes the `private` flag that protects the repository from a plain `npm publish`. */
function removePrivateFlag(packageDirectory: string): void {
  const path = join(packageDirectory, "package.json");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

  delete manifest.private;
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

function release(publishArguments: string[]): void {
  if (!publishArguments.includes("--dry-run")) {
    assertCleanWorkingTree();
  }

  npm("run", "lint");
  npm("test");
  npm("run", "clean");
  npm("run", "build");

  const workDirectory = mkdtempSync(join(tmpdir(), "pocket-db-release-"));

  try {
    // Check the packed files, not the working folder: they are what users install.
    npm("pack", "--ignore-scripts", "--pack-destination", workDirectory);
    const tarball = readdirSync(workDirectory).find((file) => file.endsWith(".tgz"));
    if (tarball === undefined) {
      throw new Error("npm pack did not write a package.");
    }

    execFileSync("tar", ["-xzf", tarball], { cwd: workDirectory, stdio: "inherit" });
    const packageDirectory = join(workDirectory, "package");

    assertDistUpToDate(join(packageDirectory, "dist"));
    assertPackageLoads(packageDirectory);
    removePrivateFlag(packageDirectory);
    npm("publish", packageDirectory, "--ignore-scripts", ...publishArguments);
  } finally {
    rmSync(workDirectory, { recursive: true, force: true });
  }
}

try {
  release(process.argv.slice(2));
} catch (error) {
  console.error(`\nRelease stopped: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}
