/**
 * Clone / backup benchmark (pocket-db only).
 *
 * Measures `db.cloneToFile()` (ADR 0014) on a synthetic collection of
 * `DOCUMENT_COUNT` documents where a share of the documents has been updated
 * or deleted, so the log holds dead records, and compares it with the two
 * other ways of getting a copy or a compacted file:
 *
 * - **cloneToFile**: one forward read of the log, sequential appends of the
 *   live records to a new file, one fsync, rename into place. Source untouched.
 * - **fs.copyFileSync**: raw OS copy of the whole file, dead records included
 *   (no liveness filter). The lower bound for "a copy", but not compacted.
 * - **compact()**: in-place compaction of the source (ADR 0009), on a fresh
 *   copy of the same database for every run.
 *
 * Also reports the single-record read path (`findOne` by `_id`, uncached),
 * which goes through `FileStorage.readOperationAtOffset` (header read, then
 * payload + CRC in one read — ADR 0015).
 *
 * Usage:
 *   npm run bench:clone --workspace benchmarks
 *   npm run bench:clone --workspace benchmarks -- --runs=9   # median of 9 (default 7)
 */
import { copyFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pocketDb } from "../src/index.js";

const DOCUMENT_COUNT = 20_000;
/** Every `UPDATE_EVERY`-th document is updated once (leaves a dead version). */
const UPDATE_EVERY = 3;
/** Every `DELETE_EVERY`-th document is deleted (leaves a dead put1 + del1). */
const DELETE_EVERY = 5;
const FIND_BY_ID_ITERATIONS = 5_000;

const runsArg = process.argv.find((arg) => arg.startsWith("--runs="));
const runs = runsArg ? Number.parseInt(runsArg.slice("--runs=".length), 10) : 7;

const directory = mkdtempSync(join(tmpdir(), "pocket-db-clone-bench-"));
let fileCounter = 0;

/** Fresh path in the benchmark directory. */
function nextPath(label: string): string {
  return join(directory, `${label}-${fileCounter++}.pdb`);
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

// --- source database with dead records ------------------------------------------

const sourcePath = nextPath("source");
const db = pocketDb({ path: sourcePath, durability: "relaxed" });
const items = db.collection("items");
items.createIndex("seq", { type: "number" });
const { insertedIds } = items.insertMany(
  Array.from({ length: DOCUMENT_COUNT }, (_, i) => ({
    seq: i,
    name: `item-${i}`,
    tags: [`tag-${i % 50}`, `tag-${(i * 7) % 50}`],
    payload: "x".repeat(200)
  }))
);
for (let i = 0; i < DOCUMENT_COUNT; i++) {
  if (i % UPDATE_EVERY === 0) items.updateOne(insertedIds[i], { $set: { updated: true } });
  if (i % DELETE_EVERY === 0) items.deleteOne(insertedIds[i]);
}
const stats = db.stats();

const rows: Array<[string, string]> = [];

// --- cloneToFile vs. raw copy vs. compact ---------------------------------------

let cloneSize = 0;
const cloneMs = medianMs(() => {
  cloneSize = db.cloneToFile(nextPath("clone")).sizeOnDisk;
});
rows.push(["cloneToFile", `${cloneMs.toFixed(1)} ms (${(cloneSize / 1024 / 1024).toFixed(1)} MiB written)`]);

const copyMs = medianMs(() => copyFileSync(sourcePath, nextPath("copy")));
rows.push(["fs.copyFileSync (no liveness filter)", `${copyMs.toFixed(1)} ms (${(stats.sizeOnDisk / 1024 / 1024).toFixed(1)} MiB written)`]);

// --- single-record reads (readOperationAtOffset) --------------------------------

const liveIds = insertedIds.filter((_, i) => i % DELETE_EVERY !== 0);
const findMs = medianMs(() => {
  for (let i = 0; i < FIND_BY_ID_ITERATIONS; i++) {
    items.findOne({ _id: liveIds[(i * 7919) % liveIds.length] });
  }
});
rows.push([`findOne by _id x${FIND_BY_ID_ITERATIONS}`, `${findMs.toFixed(1)} ms (${((findMs * 1000) / FIND_BY_ID_ITERATIONS).toFixed(2)} µs/op)`]);
db.close();

// compact() mutates its file: each run compacts its own copy of the source
// (the copy is made outside the timed section).
const compactSamples: number[] = [];
for (let run = 0; run <= runs; run++) {
  const path = nextPath("compact");
  copyFileSync(sourcePath, path);
  const compacting = pocketDb({ path, durability: "relaxed" });
  const start = performance.now();
  compacting.compact();
  const elapsed = performance.now() - start;
  compacting.close();
  if (run > 0) compactSamples.push(elapsed); // run 0 is the warmup
}
compactSamples.sort((a, b) => a - b);
rows.push(["compact() (in place)", `${compactSamples[Math.floor(compactSamples.length / 2)].toFixed(1)} ms`]);

const sourceSize = statSync(sourcePath).size;
rmSync(directory, { recursive: true, force: true });

console.log(
  `Clone benchmark — Node.js ${process.version}, ${DOCUMENT_COUNT} documents ` +
  `(${stats.documentCount} live), source ${(sourceSize / 1024 / 1024).toFixed(1)} MiB ` +
  `with ${((stats.deadBytes / stats.sizeOnDisk) * 100).toFixed(0)}% dead bytes, median of ${runs} runs`
);
for (const [label, text] of rows) {
  console.log(`  ${label.padEnd(40)} ${text}`);
}
