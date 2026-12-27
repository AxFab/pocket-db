import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

/**
 * Runs the first examples a new user copies from the README, word for word.
 * Only the import is redirected from the npm package to `src/`.
 */
const README = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const SOURCE_ENTRY = new URL("../src/index.ts", import.meta.url).href;
const PACKAGE_IMPORT = 'from "@axfab/pocket-db"';

/** First `ts` code block found after `marker`. */
function codeBlockAfter(marker: string): string {
  const start = README.indexOf(marker);
  assert.notEqual(start, -1, `README.md no longer contains "${marker}"`);

  const block = /```ts\r?\n([\s\S]*?)```/.exec(README.slice(start));
  assert.ok(block, `no ts code block after "${marker}"`);
  return block[1];
}

describe("README examples", () => {
  const initialDirectory = process.cwd();
  let directory: string;

  beforeEach(() => {
    // The examples open "./data.pdb": give each one an empty current directory.
    directory = mkdtempSync(join(tmpdir(), "pocket-db-readme-"));
    process.chdir(directory);
  });

  afterEach(() => {
    process.chdir(initialDirectory);
    rmSync(directory, { recursive: true, force: true });
  });

  for (const [name, marker] of [["introduction", "**Pocket DB**"], ["quick start", "## Quick start"]]) {
    it(`runs the ${name} example without error`, async () => {
      const code = codeBlockAfter(marker);
      assert.ok(code.includes(PACKAGE_IMPORT), "the example must be complete, with its import");

      const file = join(directory, "app.mjs");
      writeFileSync(file, code.replace(PACKAGE_IMPORT, `from "${SOURCE_ENTRY}"`));
      await import(pathToFileURL(file).href);
    });
  }
});
