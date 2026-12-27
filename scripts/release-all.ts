/**
 * Checks pocket-db and its companions (pocket-shell, pocket-desk,
 * pocket-examples) together, then publishes and tags what is ready.
 *
 * Usage:
 *   npm run release:all                 check everything, change nothing
 *   npm run release:all -- --publish    same checks, then publish, tag, push the tags
 *   npm run release:all -- --align      give the companions the major.minor of the
 *                                       published pocket-db (version, dependency, lockfile)
 *   --allow-old-benchmarks              only warn when the benchmark results are old
 *
 * The companions cannot depend on a version that npm does not have yet, so a new
 * minor of pocket-db takes two rounds: publish pocket-db, `--align` and commit the
 * companions, then run `--publish` again for them. In the first round, the
 * companions are tested against the pocket-db about to be published.
 *
 * The script never commits. Everything is tested in fresh clones of the current
 * commits, with their own `npm ci`: what is checked is what is committed.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { ROOT } from "./check-dist.js";
import { decideRelease, hasChangelogEntry, minorOf, type ReleaseStep } from "./release-plan.js";

const PACKAGE = "@axfab/pocket-db";
const BRANCH = "develop";

interface Project {
  /** Repository name on GitHub; the local folder can have another name. */
  repository: string;
  /** npm scripts that must pass, in each package folder. */
  scripts: string[];
  /** Published on npm. */
  onNpm?: boolean;
  /** Has versions and tags. The examples do not. */
  versioned?: boolean;
  /** Paths whose changes reach the users, so need a new version. */
  shipped?: string[];
  /** Shown once the tag is pushed. */
  afterTag?: string;
}

const LIBRARY: Project = {
  repository: "pocket-db",
  scripts: ["lint", "test", "build", "check:dist"],
  onNpm: true,
  versioned: true,
  shipped: ["src"]
};

const COMPANIONS: Project[] = [
  {
    repository: "pocket-shell",
    scripts: ["lint", "test", "build"],
    onNpm: true,
    versioned: true,
    shipped: ["src"]
  },
  {
    repository: "pocket-desk",
    scripts: ["test", "build"],
    versioned: true,
    shipped: ["src", "electron", "build", "package-lock.json"],
    afterTag: "GitHub Actions builds the installers. Publish the draft: https://github.com/AxFab/pocket-desk/releases"
  },
  { repository: "pocket-examples", scripts: ["test"] }
];

interface Manifest {
  name: string;
  version: string;
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
}

/** State of one repository while the script runs. */
interface Checkout {
  project: Project;
  root: string;
  head: string;
  /** Folders with a `package.json`: the root, or one per example. */
  packages: string[];
  steps: ReleaseStep[];
  /** Fresh clone, once the tests ran. */
  clone?: string;
}

let failures = 0;

const report = {
  ok: (text: string): void => console.log(`  ✓ ${text}`),
  /** Not an error, but to be known. */
  note: (text: string): void => console.log(`  • ${text}`),
  fail: (text: string): void => {
    failures += 1;
    console.log(`  ✗ ${text}`);
  }
};

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Environment without what `npm run` added about pocket-db itself, for commands run in other projects. */
const environment = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(npm_package_|npm_lifecycle_|npm_config_local_prefix$|INIT_CWD$)/i.test(name))
);

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Same as {@link git}, but `undefined` when the command fails. */
function tryGit(root: string, ...args: string[]): string | undefined {
  try {
    return git(root, ...args);
  } catch {
    return undefined;
  }
}

function npmCommand(args: string[]): [string, string[]] {
  // Path of npm's own script, set by `npm run`. Avoids `npm.cmd` issues on Windows.
  const npmCli = process.env.npm_execpath;

  if (npmCli === undefined) {
    throw new Error("Start this script with `npm run release:all`.");
  }

  return [process.execPath, [npmCli, ...args]];
}

/** The lines that say what failed (test runner, compiler, linter), or the end of the output. */
function excerpt(output: string): string {
  const lines = output.trim().split("\n");
  const relevant = lines.filter((line) => /\bnot ok\b|✖|\berror\b/i.test(line));

  return (relevant.length > 0 ? relevant.slice(0, 20) : lines.slice(-20)).map((line) => `      ${line.trim()}`).join("\n");
}

/** Runs npm and returns its output; throws with an excerpt of the output when it fails. */
function npm(cwd: string, ...args: string[]): string {
  const [command, commandArguments] = npmCommand(args);
  const result = spawnSync(command, commandArguments, { cwd, env: environment, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

  if (result.status !== 0) {
    throw new Error(`npm ${args.join(" ")} failed:\n${excerpt(`${result.stdout ?? ""}\n${result.stderr ?? ""}`)}`);
  }

  return result.stdout;
}

/** Runs npm in the terminal of the user, who may have to answer (one-time password). */
function npmInteractive(cwd: string, ...args: string[]): void {
  const [command, commandArguments] = npmCommand(args);
  execFileSync(command, commandArguments, { cwd, env: environment, stdio: "inherit" });
}

function isOnNpm(name: string, version: string): boolean {
  const versions = JSON.parse(npm(ROOT, "view", name, "versions", "--json", "--prefer-online")) as string | string[];
  return [versions].flat().includes(version);
}

function readManifest(directory: string): Manifest {
  return JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as Manifest;
}

function readLock(directory: string): { version?: string; packages?: Record<string, { version?: string }> } {
  return JSON.parse(readFileSync(join(directory, "package-lock.json"), "utf8"));
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/** Finds the clone of a repository next to pocket-db, by its `origin` URL. */
function locate(project: Project): Checkout {
  const parent = resolve(ROOT, "..");
  const matches = readdirSync(parent)
    .map((name) => join(parent, name))
    .filter((directory) => existsSync(join(directory, ".git")))
    .filter((directory) => {
      const url = tryGit(directory, "remote", "get-url", "origin") ?? "";
      return new RegExp(`[/:]AxFab/${project.repository}(\\.git)?/?$`, "i").test(url);
    });

  if (matches.length !== 1) {
    throw new Error(
      `Expected one clone of AxFab/${project.repository} in ${parent}, found ${matches.length}` +
      `${matches.length > 1 ? ` (${matches.map((directory) => basename(directory)).join(", ")})` : ""}.`
    );
  }

  const root = matches[0];
  const packages = existsSync(join(root, "package.json"))
    ? [root]
    : readdirSync(root).map((name) => join(root, name)).filter((directory) => existsSync(join(directory, "package.json")));

  return { project, root, head: git(root, "rev-parse", "HEAD"), packages, steps: [] };
}

/** Right branch, everything committed, nothing to push or to pull. */
function checkGit({ root }: Checkout): void {
  const branch = git(root, "rev-parse", "--abbrev-ref", "HEAD");

  if (branch !== BRANCH) {
    report.fail(`on branch ${branch}, expected ${BRANCH}`);
    return;
  }

  const changes = git(root, "status", "--porcelain").split("\n").filter((line) => line !== "");

  if (changes.length > 0) {
    report.fail(`${changes.length} file(s) not committed`);
  } else {
    report.ok(`everything is committed on ${BRANCH}`);
  }

  if (tryGit(root, "fetch", "--quiet", "origin", BRANCH) === undefined) {
    report.fail("cannot fetch origin");
    return;
  }

  const [behind, ahead] = git(root, "rev-list", "--left-right", "--count", `FETCH_HEAD...HEAD`).split(/\s+/).map(Number);

  if (ahead > 0 || behind > 0) {
    report.fail(`not in sync with origin: ${ahead} commit(s) to push, ${behind} to pull`);
  } else {
    report.ok("in sync with origin");
  }
}

/**
 * Compares `package.json`, its lockfile, npm and the tags; fills `checkout.steps`.
 * @returns `true` when this version is already released.
 */
function checkVersion(checkout: Checkout): boolean {
  const { project, root, head } = checkout;
  const { name, version } = readManifest(root);

  if (readLock(root).version !== version) {
    report.fail(`package-lock.json has version ${readLock(root).version}, package.json has ${version}`);
  }

  const tag = `v${version}`;
  const localTag = tryGit(root, "rev-parse", "--quiet", "--verify", `refs/tags/${tag}^{commit}`);
  // The second pattern gives the commit of an annotated tag; it comes last when it exists.
  const remoteTag = git(root, "ls-remote", "--tags", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`)
    .split("\n").at(-1)?.split(/\s/)[0] || undefined;
  const tagged = localTag ?? remoteTag;
  const changedSinceTag = tagged !== undefined && tagged !== head &&
    tryGit(root, "diff", "--quiet", tagged, head, "--", ...(project.shipped ?? [])) === undefined;

  const decision = decideRelease({
    version,
    head,
    localTag,
    remoteTag,
    onNpm: project.onNpm ? isOnNpm(name, version) : undefined,
    changedSinceTag
  });

  if ("blocked" in decision) {
    report.fail(`version ${version}: ${decision.blocked}`);
    return false;
  }

  checkout.steps = decision.steps;

  if (decision.steps.length === 0) {
    report.ok(`version ${version} is already released`);
    return true;
  }

  report.ok(`version ${version} to release (${decision.steps.join(", ")})`);

  const changelog = join(root, "CHANGELOG.md");

  if (existsSync(changelog)) {
    if (hasChangelogEntry(readFileSync(changelog, "utf8"), version)) {
      report.ok(`CHANGELOG.md describes ${version}`);
    } else {
      report.fail(`CHANGELOG.md has no "## [${version}]" section`);
    }
  }

  return false;
}

/** The benchmark results must be at least as recent as the last change of `src/`. */
function checkBenchmarks({ root }: Checkout, allowOld: boolean): void {
  const results = "benchmarks/RESULTS.md";
  const measured = git(root, "log", "-1", "--format=%H", "--", results);
  const changed = git(root, "diff", "--name-only", measured, "HEAD", "--", "src").split("\n").filter((line) => line !== "");

  if (changed.length === 0) {
    report.ok("benchmark results are up to date");
    return;
  }

  const date = git(root, "log", "-1", "--format=%cs", measured);
  const message = `${changed.length} file(s) of src/ changed since the benchmark results of ${date}: run \`npm run bench\` and commit`;

  if (allowOld) {
    report.note(message);
  } else {
    report.fail(message);
  }
}

/**
 * What does not follow the major.minor of pocket-db in a companion: its version,
 * its dependency or its lockfile. Empty when it is aligned.
 */
function misalignments({ project, root, packages }: Checkout, minor: string): string[] {
  const found: string[] = [];
  const foldersByProblem = new Map<string, string[]>();

  if (project.versioned && minorOf(readManifest(root).version) !== minor) {
    found.push(`version ${readManifest(root).version}`);
  }

  for (const directory of packages) {
    const range = readManifest(directory).dependencies?.[PACKAGE] ?? "none";
    const locked = readLock(directory).packages?.[`node_modules/${PACKAGE}`]?.version ?? "none";

    for (const [name, version] of [["dependency", range], ["lockfile", locked]]) {
      if (version === "none" || minorOf(version) !== minor) {
        const problem = `${name} ${version}`;
        foldersByProblem.set(problem, [...(foldersByProblem.get(problem) ?? []), basename(directory)]);
      }
    }
  }

  for (const [problem, folders] of foldersByProblem) {
    const where = folders.length === packages.length ? "every package" : folders.join(", ");
    found.push(packages[0] === root ? problem : `${problem} in ${where}`);
  }

  return found;
}

/**
 * Runs the npm scripts of a project in a fresh clone of its current commit.
 *
 * @param candidate Package of the pocket-db about to be published, installed
 *   instead of the version of the lockfile.
 */
function runScripts(checkout: Checkout, workDirectory: string, candidate?: string): void {
  const { project, root, packages } = checkout;
  const clone = join(workDirectory, project.repository);
  git(root, "clone", "--quiet", "--no-tags", root, clone);

  for (const directory of packages) {
    const target = directory === root ? clone : join(clone, basename(directory));
    const label = directory === root ? "" : `${basename(directory)}: `;

    try {
      npm(target, "ci", "--ignore-scripts", "--no-audit", "--no-fund");

      if (candidate !== undefined) {
        npm(target, "install", "--no-save", "--ignore-scripts", "--no-audit", "--no-fund", candidate);
        const expected = readManifest(ROOT).version;
        const installed = readManifest(join(target, "node_modules", PACKAGE)).version;

        if (installed !== expected) {
          throw new Error(`tested with ${PACKAGE} ${installed} instead of ${expected}`);
        }
      }

      for (const script of project.scripts) {
        npm(target, "run", script);
      }

      report.ok(`${label}${project.scripts.join(", ")}`);
    } catch (error) {
      report.fail(`${label}${messageOf(error)}`);
    }
  }

  checkout.clone = clone;
}

/** Packs a clone and returns the path of the package. */
function pack(clone: string, workDirectory: string): string {
  const directory = mkdtempSync(join(workDirectory, "pack-"));
  npm(clone, "pack", "--ignore-scripts", "--pack-destination", directory);
  // Not read from `npm pack --json`: npm 12 does not give the same structure as npm 10.
  const tarball = readdirSync(directory).find((file) => file.endsWith(".tgz"));

  if (tarball === undefined) {
    throw new Error("npm pack did not write a package.");
  }

  return join(directory, tarball);
}

/** Installs a package in an empty folder and checks that its command gives the expected version. */
function assertCommandWorks(tarball: string, manifest: Manifest, workDirectory: string): void {
  const directory = mkdtempSync(join(workDirectory, "install-"));
  npm(directory, "install", "--prefix", directory, "--ignore-scripts", "--no-audit", "--no-fund", tarball);

  const command = Object.values(manifest.bin ?? {})[0];
  const output = execFileSync(process.execPath, [join(directory, "node_modules", manifest.name, command), "--version"], {
    cwd: directory,
    encoding: "utf8"
  }).trim();

  if (output !== manifest.version) {
    throw new Error(`the installed command reports version "${output}", expected ${manifest.version}`);
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** Tags, publishes and pushes the tag; only the missing steps when a release stopped halfway. */
function release(checkout: Checkout, workDirectory: string): void {
  const { project, root, head, steps } = checkout;
  const manifest = readManifest(root);
  const tag = `v${manifest.version}`;
  console.log(`\n${project.repository} ${manifest.version}`);

  if (steps.includes("publish")) {
    // Before the tag: nothing to undo if the package is not usable.
    const tarball = project === LIBRARY ? undefined : pack(checkout.clone!, workDirectory);

    if (tarball !== undefined) {
      assertCommandWorks(tarball, manifest, workDirectory);
    }

    if (steps.includes("tag")) {
      git(root, "tag", tag, head);
    }

    try {
      if (tarball === undefined) {
        npmInteractive(root, "run", "release");
      } else {
        npmInteractive(root, "publish", tarball, "--ignore-scripts");
      }
    } catch {
      if (steps.includes("tag")) {
        git(root, "tag", "--delete", tag);
      }
      throw new Error(`npm did not publish ${manifest.name} ${manifest.version}. Nothing was tagged.`);
    }

    report.ok("published on npm");
  } else if (steps.includes("tag")) {
    git(root, "tag", tag, head);
  }

  if (steps.includes("push-tag")) {
    git(root, "push", "--quiet", "origin", `refs/tags/${tag}`);
    report.ok(`tag ${tag} pushed`);
  }

  if (project.afterTag !== undefined) {
    report.note(project.afterTag);
  }
}

/** Gives the companions the major.minor of pocket-db. Leaves the result to be reviewed and committed. */
function align(library: Checkout, companions: Checkout[]): void {
  const { version } = readManifest(library.root);
  const minor = minorOf(version);

  if (!isOnNpm(PACKAGE, version)) {
    throw new Error(`${PACKAGE} ${version} is not on npm (yet): publish it first, or wait a minute.`);
  }

  for (const checkout of companions) {
    const { project, root, packages } = checkout;
    console.log(`\n${project.repository}`);

    if (misalignments(checkout, minor).length === 0) {
      report.ok(`already on ${minor}`);
      continue;
    }

    if (git(root, "status", "--porcelain") !== "") {
      report.fail("has changes that are not committed: left as it is");
      continue;
    }

    if (project.versioned && minorOf(readManifest(root).version) !== minor) {
      npm(root, "version", `${minor}.0`, "--no-git-tag-version");
      report.ok(`version ${minor}.0`);
    }

    for (const directory of packages) {
      npm(directory, "install", "--no-audit", "--no-fund", `${PACKAGE}@^${version}`);
    }

    report.ok(`${PACKAGE} ^${version}${packages.length > 1 ? ` in ${packages.length} packages` : ""}`);

    if (existsSync(join(root, "CHANGELOG.md")) && !hasChangelogEntry(readFileSync(join(root, "CHANGELOG.md"), "utf8"), readManifest(root).version)) {
      report.note(`write the "## [${readManifest(root).version}]" section of CHANGELOG.md`);
    }
  }

  console.log("\nReview, commit and push these changes, then run `npm run release:all` again.");
  process.exitCode = failures > 0 ? 1 : 0;
}

/** Asks for an explicit word: a published version can never be replaced. */
async function confirm(question: string, word: string): Promise<boolean> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });

  try {
    return (await terminal.question(`${question} Type "${word}" to go on: `)).trim() === word;
  } finally {
    terminal.close();
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function main(options: Set<string>): Promise<void> {
  const known = ["--publish", "--align", "--allow-old-benchmarks"];
  const unknown = [...options].filter((option) => !known.includes(option));

  if (unknown.length > 0) {
    throw new Error(`Unknown option ${unknown.join(", ")}. Options: ${known.join(", ")}.`);
  }

  if (options.has("--publish") && !process.stdin.isTTY) {
    throw new Error("--publish needs a terminal, to ask for a confirmation.");
  }

  const library = locate(LIBRARY);
  const companions = COMPANIONS.map(locate);

  if (options.has("--align")) {
    align(library, companions);
    return;
  }

  // Quick checks first: the tests are only worth running on committed, consistent versions.
  console.log("\npocket-db");
  checkGit(library);

  if (!checkVersion(library)) {
    checkBenchmarks(library, options.has("--allow-old-benchmarks"));
  }

  const minor = minorOf(readManifest(library.root).version);
  const libraryToPublish = library.steps.includes("publish");

  let companionsToAlign = false;

  for (const checkout of companions) {
    console.log(`\n${checkout.project.repository}`);
    checkGit(checkout);
    const misaligned = misalignments(checkout, minor);

    if (misaligned.length === 0) {
      report.ok(`follows pocket-db ${minor}`);

      if (checkout.project.versioned) {
        checkVersion(checkout);
      }
    } else if (libraryToPublish) {
      companionsToAlign = true;
      report.note(`to move to ${minor} once pocket-db is published (${misaligned.join(", ")})`);
    } else {
      report.fail(`does not follow pocket-db ${minor}: ${misaligned.join(", ")}. Run \`npm run release:all -- --align\``);
    }
  }

  if (failures > 0) {
    console.log(`\n${failures} problem(s). The tests were not run.`);
    process.exitCode = 1;
    return;
  }

  if (options.has("--publish") && [library, ...companions].some((checkout) => checkout.steps.includes("publish"))) {
    // Fails now rather than after the tests when the user is not logged in.
    console.log(`\nnpm user: ${npm(ROOT, "whoami").trim()}`);
  }

  const workDirectory = mkdtempSync(join(tmpdir(), "pocket-release-"));

  try {
    console.log("\nTests, in fresh clones");
    console.log(" pocket-db");
    runScripts(library, workDirectory);
    const candidate = libraryToPublish && failures === 0 ? pack(library.clone!, workDirectory) : undefined;

    for (const checkout of companions) {
      console.log(` ${checkout.project.repository}${candidate === undefined ? "" : ", with the pocket-db to publish"}`);
      runScripts(checkout, workDirectory, candidate);
    }

    if (failures > 0) {
      console.log(`\n${failures} problem(s).`);
      process.exitCode = 1;
      return;
    }

    const ready = [library, ...companions].filter((checkout) => checkout.steps.length > 0);

    if (ready.length === 0) {
      console.log("\nEverything is released and aligned.");
      return;
    }

    console.log("\nReady:");
    for (const { project, root, steps } of ready) {
      console.log(`  ${project.repository} ${readManifest(root).version}: ${steps.join(", ")}`);
    }

    if (!options.has("--publish")) {
      console.log("\nNothing was changed. Run `npm run release:all -- --publish` to do it.");
      return;
    }

    if (!(await confirm("A version published on npm can never be replaced.", "publish"))) {
      console.log("Nothing was changed.");
      return;
    }

    for (const { root, head, project } of ready) {
      if (git(root, "rev-parse", "HEAD") !== head || git(root, "status", "--porcelain") !== "") {
        throw new Error(`${project.repository} changed since the checks: run the script again.`);
      }
    }

    for (const checkout of ready) {
      release(checkout, workDirectory);
    }

    if (companionsToAlign) {
      console.log("\nNext: `npm run release:all -- --align` for the companions.");
    }
  } finally {
    rmSync(workDirectory, { recursive: true, force: true });
  }
}

try {
  await main(new Set(process.argv.slice(2)));
} catch (error) {
  console.error(`\nStopped: ${messageOf(error)}`);
  process.exitCode = 1;
}
