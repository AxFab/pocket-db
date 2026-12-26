import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { compareDirectories } from "../scripts/check-dist.js";

// Tests for the comparison that stops a release when dist/ is stale. The full
// check (compile, then compare) runs in CI with `npm run check:dist`.

describe("compareDirectories", () => {
  let root: string;
  let actual: string;
  let expected: string;

  /** Writes `files` (relative path → content) under `directory`. */
  function write(directory: string, files: Record<string, string>): void {
    for (const [file, content] of Object.entries(files)) {
      const path = join(directory, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pocket-db-check-dist-"));
    actual = join(root, "actual");
    expected = join(root, "expected");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("finds no difference between identical folders", () => {
    const files = { "index.js": "a", "cjs/index.js": "b" };
    write(actual, files);
    write(expected, files);

    assert.deepEqual(compareDirectories(actual, expected), { missing: [], unexpected: [], changed: [] });
  });

  it("reports missing, unexpected and changed files, including in subfolders", () => {
    write(actual, { "index.js": "a", "storage/old.js": "x", "cjs/index.js": "old" });
    write(expected, { "index.js": "a", "storage/encryption.js": "y", "cjs/index.js": "new" });

    assert.deepEqual(compareDirectories(actual, expected), {
      missing: ["storage/encryption.js"],
      unexpected: ["storage/old.js"],
      changed: ["cjs/index.js"]
    });
  });

  it("reports every file as missing when the folder does not exist", () => {
    write(expected, { "index.js": "a" });

    assert.deepEqual(compareDirectories(actual, expected).missing, ["index.js"]);
  });
});
