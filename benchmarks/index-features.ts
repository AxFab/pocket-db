/**
 * Multikey / partial index benchmark (pocket-db only).
 *
 * Measures what the Tier-1 index features cost and what they buy, on a
 * synthetic collection of `DOCUMENT_COUNT` documents, each with a scalar
 * `owner`, an array of `TAGS_PER_DOCUMENT` tags and a `status` that is
 * `"archived"` for most documents:
 *
 * - **find**: `{ tags: "tag-7" }` by full scan vs. multikey index, and
 *   `{ owner, status != archived }` through a plain index vs. a partial index
 *   that skips the archived documents.
 * - **insertOne**: write cost with no index, a scalar index (the baseline,
 *   unchanged by this feature), a multikey index (one entry per tag) and a
 *   partial index (most documents skipped).
 * - **createIndex**: backfill cost over the populated collection.
 *
 * Cases that need a feature the checked-out `src/` does not have (so the same
 * script can be run against an older revision for a "before" baseline) are
 * reported as `n/a` rather than measured against silently-ignored options.
 *
 * Usage:
 *   npm run bench:index --workspace benchmarks
 *   npm run bench:index --workspace benchmarks -- --runs=9   # median of 9 (default 7)
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pocketDb } from "../src/index.js";
import type { Collection, Database } from "../src/api/types.js";

const DOCUMENT_COUNT = 5_000;
const TAG_VOCABULARY = 50;
const TAGS_PER_DOCUMENT = 4;
const OWNER_COUNT = 200;
const ACTIVE_FILTER = { status: { $ne: "archived" } };

const runsArg = process.argv.find((arg) => arg.startsWith("--runs="));
const runs = runsArg ? Number.parseInt(runsArg.slice("--runs=".length), 10) : 7;

const directory = mkdtempSync(join(tmpdir(), "pocket-db-index-bench-"));
let databaseCounter = 0;

/** Deterministic document `i`: ~10% active, the rest archived. */
function makeDocument(i: number): Record<string, unknown> {
  return {
    seq: i,
    owner: `owner-${i % OWNER_COUNT}`,
    tags: Array.from({ length: TAGS_PER_DOCUMENT }, (_, k) => `tag-${(i * 7 + k * 13) % TAG_VOCABULARY}`),
    status: i % 10 === 0 ? "active" : "archived"
  };
}

function openDatabase(): { db: Database; items: Collection } {
  const db = pocketDb({ path: join(directory, `bench-${databaseCounter++}.pdb`), durability: "relaxed" });
  return { db, items: db.collection("items") };
}

function populated(): { db: Database; items: Collection } {
  const handle = openDatabase();
  const documents = Array.from({ length: DOCUMENT_COUNT }, (_, i) => makeDocument(i));
  handle.items.insertMany(documents);
  return handle;
}

/** Median of `runs` timings (milliseconds) of `fn`, after one warmup call. */
function medianMs(fn: () => void): number {
  fn();
  const samples: number[] = [];
  for (let run = 0; run < runs; run++) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

// --- feature detection: run unchanged against an older revision ----------------

function supportsMultikey(): boolean {
  const { db, items } = openDatabase();
  items.insertOne({ t: ["a"] });
  items.createIndex("t", { type: "string" });
  const supported = items.find({ t: "a" }).toArray().length === 1;
  db.close();
  return supported;
}

function supportsPartial(): boolean {
  const { db, items } = openDatabase();
  items.createIndex("t", { type: "string", partialFilterExpression: { a: 1 } } as never);
  const supported = (items.getIndexes()[0] as { partialFilterExpression?: unknown }).partialFilterExpression !== undefined;
  db.close();
  return supported;
}

const multikey = supportsMultikey();
const partial = supportsPartial();

const rows: Array<[string, number | null, string]> = [];

function row(label: string, value: number | null, unit: string): void {
  rows.push([label, value, unit]);
}

// --- find ------------------------------------------------------------------------

{
  const { db, items } = populated();
  const ownerQuery = { owner: "owner-0", ...ACTIVE_FILTER };

  row("find tag, full scan", medianMs(() => items.find({ tags: "tag-7" }).toArray()), "ms");
  if (multikey) {
    items.createIndex("tags", { type: "string" });
    row("find tag, multikey index", medianMs(() => items.find({ tags: "tag-7" }).toArray()), "ms");
  } else {
    row("find tag, multikey index", null, "ms");
  }

  items.createIndex("owner", { type: "string" });
  row("find owner+active, plain index", medianMs(() => items.find(ownerQuery).toArray()), "ms");
  db.close();
}

if (partial) {
  const { db, items } = populated();
  items.createIndex("owner", { type: "string", partialFilterExpression: ACTIVE_FILTER });
  row("find owner+active, partial index", medianMs(() => items.find({ owner: "owner-0", ...ACTIVE_FILTER }).toArray()), "ms");
  db.close();
} else {
  row("find owner+active, partial index", null, "ms");
}

// --- insertOne -------------------------------------------------------------------

function insertCost(setup: (items: Collection) => void): number {
  const { db, items } = openDatabase();
  setup(items);
  let next = 0;
  const batch = 500;
  const ms = medianMs(() => {
    for (let i = 0; i < batch; i++) items.insertOne(makeDocument(next++));
  });
  db.close();
  return (batch / ms) * 1000;
}

row("insertOne, no index", insertCost(() => {}), "ops/s");
row("insertOne, scalar index", insertCost((items) => items.createIndex("owner", { type: "string" })), "ops/s");
row(
  "insertOne, multikey index",
  multikey ? insertCost((items) => items.createIndex("tags", { type: "string" })) : null,
  "ops/s"
);
row(
  "insertOne, partial index (90% skipped)",
  partial
    ? insertCost((items) => items.createIndex("owner", { type: "string", partialFilterExpression: ACTIVE_FILTER }))
    : null,
  "ops/s"
);

// --- createIndex backfill ----------------------------------------------------------

function createCost(field: string, options: object): number {
  const samples: number[] = [];
  for (let run = 0; run < runs; run++) {
    const { db, items } = populated();
    const start = performance.now();
    items.createIndex(field, { type: "string", ...options });
    samples.push(performance.now() - start);
    db.close();
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

row("createIndex, scalar", createCost("owner", {}), "ms");
row("createIndex, multikey", multikey ? createCost("tags", {}) : null, "ms");
row("createIndex, partial", partial ? createCost("owner", { partialFilterExpression: ACTIVE_FILTER }) : null, "ms");

rmSync(directory, { recursive: true, force: true });

console.log(
  `Index features benchmark — Node.js ${process.version}, ${DOCUMENT_COUNT} documents, median of ${runs} runs`
);
for (const [label, value, unit] of rows) {
  const text = value === null ? "n/a (feature not available)" : `${value >= 100 ? Math.round(value).toLocaleString("en-US") : value.toFixed(2)} ${unit}`;
  console.log(`  ${label.padEnd(40)} ${text}`);
}
