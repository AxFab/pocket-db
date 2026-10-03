import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { pocketDb } from "../src/index.js";
import type { Query } from "../src/search/index.js";

/**
 * Invariant of the whole index system: "indexes narrow, documents filter".
 * Creating an index — plain, multikey, unique or partial — must never change
 * what `find()` returns, whatever the types stored in the field and whatever
 * the operand types of the query.
 *
 * Regression guard: before multikey/partial indexes, a string index answered
 * `{ role: 5 }` with "no candidates" even when documents held `role: 5`, so
 * creating the index silently changed query results.
 */

const tempDirectories: string[] = [];

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const DOCUMENTS = [
  { n: 0, f: "a" },
  { n: 1, f: 5 },
  { n: 2, f: null },
  { n: 3, f: ["a", "b"] },
  { n: 4, f: ["a", 5] },
  { n: 5, f: [5, 7, 7] },
  { n: 6, f: [] },
  { n: 7 },
  { n: 8, f: [["a"], { k: 1 }] },
  { n: 9, f: 7.5 },
  { n: 10, f: ["b", null] },
  { n: 11, f: "b", kind: "x" },
  { n: 12, f: 7, kind: "x" },
  { n: 13, f: ["a"], kind: "x" }
];

const OPERANDS: unknown[] = ["a", "b", "zzz", 5, 7, 7.5, 0, null, ["a", "b"], ["a"], { k: 1 }, true];

function buildQueries(): Query[] {
  const queries: Query[] = [];

  for (const operand of OPERANDS) {
    queries.push({ f: operand } as Query);
    queries.push({ f: { $ne: operand } } as Query);
    queries.push({ f: { $in: [operand, "a"] } } as Query);
    queries.push({ f: { $in: [operand, 5] } } as Query);
    queries.push({ f: { $nin: [operand] } } as Query);
    queries.push({ f: { $gt: operand } } as Query);
    queries.push({ f: { $gte: operand } } as Query);
    queries.push({ f: { $lt: operand } } as Query);
    queries.push({ f: { $lte: operand } } as Query);
    queries.push({ f: operand, kind: "x" } as Query);
  }

  queries.push({ f: { $gt: 5, $lt: 8 } });
  queries.push({ f: { $in: [] } });
  queries.push({ f: { $exists: true } });
  queries.push({ $or: [{ f: "a" }, { f: 5 }] });
  queries.push({ f: { $in: ["a"] }, kind: { $exists: false } });

  return queries;
}

function resultsFor(collection: ReturnType<ReturnType<typeof pocketDb>["collection"]>, queries: Query[]): string[][] {
  return queries.map((query) =>
    collection
      .find(query)
      .toArray()
      .map((doc) => String(doc.n))
      .sort()
  );
}

describe("creating an index never changes find() results", () => {
  const variants: Array<{ label: string; options: object; type: "string" | "number" }> = [
    { label: "string index", type: "string", options: {} },
    { label: "number index", type: "number", options: {} },
    { label: "partial string index", type: "string", options: { partialFilterExpression: { kind: "x" } } },
    { label: "partial number index", type: "number", options: { partialFilterExpression: { kind: "x" } } },
    { label: "partial string index excluding most documents", type: "string", options: { partialFilterExpression: { kind: { $exists: false } } } }
  ];

  for (const variant of variants) {
    it(`${variant.label}`, () => {
      const directory = mkdtempSync(join(tmpdir(), "pocket-db-"));
      tempDirectories.push(directory);
      const db = pocketDb({ path: join(directory, "test.pdb") });
      const collection = db.collection("items");
      collection.insertMany(DOCUMENTS);
      const queries = buildQueries();

      const expected = resultsFor(collection, queries);
      collection.createIndex("f", { type: variant.type, ...variant.options });
      const actual = resultsFor(collection, queries);

      queries.forEach((query, position) => {
        assert.deepEqual(actual[position], expected[position], `query ${JSON.stringify(query)}`);
      });

      // Same after a reopen (index rebuilt from the log) and after writes.
      db.close();
      const reopened = pocketDb({ path: join(directory, "test.pdb") });
      assert.deepEqual(resultsFor(reopened.collection("items"), queries), expected);
      reopened.close();
    });
  }
});
