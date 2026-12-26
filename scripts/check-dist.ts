/**
 * Checks that a build folder matches the current sources.
 *
 * Usage: `npm run check:dist` (after `npm run build`), or
 * `node --import tsx scripts/check-dist.ts [folder]`. Exits with code 1 and
 * lists the differences when the folder is stale or incomplete.
 *
 * Why: 0.3.0 was published with the `dist/` of 0.2.1. The build normally runs
 * from the `prepack` hook, which npm skips when `ignore-scripts` is `true`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Repository root. */
export const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Differences between a build folder and a fresh build, as sorted relative paths. */
export interface DirectoryDifferences {
  /** Files of the fresh build that the checked folder does not have. */
  missing: string[];
  /** Files of the checked folder that the sources no longer produce. */
  unexpected: string[];
  /** Files present in both with different contents. */
  changed: string[];
}

/** Lists every file under `directory`, as sorted paths relative to it, with `/` separators. */
function listFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];

  const files: string[] = [];
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) visit(path);
      else files.push(relative(directory, path).replaceAll("\\", "/"));
    }
  };

  visit(directory);
  return files.sort();
}

/**
 * Compares two folders file by file, byte by byte.
 *
 * @param actual   Folder to check. A folder that does not exist counts as empty.
 * @param expected Reference folder.
 */
export function compareDirectories(actual: string, expected: string): DirectoryDifferences {
  const actualFiles = new Set(listFiles(actual));
  const expectedFiles = new Set(listFiles(expected));

  return {
    missing: [...expectedFiles].filter((file) => !actualFiles.has(file)),
    unexpected: [...actualFiles].filter((file) => !expectedFiles.has(file)),
    changed: [...expectedFiles].filter(
      (file) => actualFiles.has(file) && !readFileSync(join(actual, file)).equals(readFileSync(join(expected, file)))
    )
  };
}

/**
 * Compiles the sources into a temporary folder and compares `directory` to it.
 *
 * @param directory Build folder to check, `dist/` or the one of an unpacked package.
 * @throws Error listing the differences, or when the sources do not compile.
 */
export function assertDistUpToDate(directory: string): void {
  // At the same depth as dist/, so that the relative paths in source maps match.
  const reference = mkdtempSync(join(ROOT, ".dist-check-"));

  try {
    const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    const compile = (project: string, outDir: string): void => {
      execFileSync(process.execPath, [tsc, "-p", project, "--outDir", outDir], { cwd: ROOT, stdio: "inherit" });
    };

    compile("tsconfig.json", reference);
    compile("tsconfig.cjs.json", join(reference, "cjs"));
    // Same file as the one written by the "build:cjs" script.
    writeFileSync(join(reference, "cjs", "package.json"), '{"type":"commonjs"}\n');

    const { missing, unexpected, changed } = compareDirectories(directory, reference);
    const lines = [
      ...missing.map((file) => `  missing:    ${file}`),
      ...unexpected.map((file) => `  unexpected: ${file}`),
      ...changed.map((file) => `  changed:    ${file}`)
    ];

    if (lines.length > 0) {
      throw new Error(
        `${directory} does not match the sources (${lines.length} file(s)):\n${lines.join("\n")}\n` +
        "Run `npm run clean && npm run build`."
      );
    }
  } finally {
    rmSync(reference, { recursive: true, force: true });
  }
}

// Command line entry point; skipped when imported by release.ts or the tests.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const directory = resolve(process.argv[2] ?? join(ROOT, "dist"));

  try {
    assertDistUpToDate(directory);
    console.log(`${directory} is up to date.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
