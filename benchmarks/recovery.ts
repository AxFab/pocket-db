/**
 * Crash recovery benchmark (pocket-db only).
 *
 * Measures `open()` on the same database in three states (ADR 0026):
 *
 * - **clean**: `DOCUMENT_COUNT` documents, then a committed `insertMany` of
 *   `BATCH_COUNT` documents.
 * - **crash mid-batch**: same file without the final commit record. `open()`
 *   discards the batch and truncates the file.
 * - **writes after an abandoned batch**: what 0.2.1 and earlier produced. The
 *   crashed batch is followed by a write to another collection.
 *
 * Usage:
 *   npm run bench:recovery --workspace benchmarks
 *   npm run bench:recovery --workspace benchmarks -- --runs=9   # default 7
 */
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pocketDb } from "../src/index.js";

const DOCUMENT_COUNT = 50_000;
const BATCH_COUNT = 50_000;
/** Size of a `txnc` record: identifier, length and CRC32, no payload. */
const COMMIT_BYTES = 12;

const runsArg = process.argv.find((arg) => arg.startsWith("--runs="));
const runs = runsArg ? Number.parseInt(runsArg.slice("--runs=".length), 10) : 7;

const directory = mkdtempSync(join(tmpdir(), "pocket-db-recovery-bench-"));
const documents = (count: number) =>
  Array.from({ length: count }, (_, seq) => ({ seq, payload: "x".repeat(200) }));

/** Median time (ms) of `open()` on a fresh copy of `source`, after one warmup. */
function medianOpenMs(source: string): number {
  const samples: number[] = [];

  for (let run = 0; run <= runs; run++) {
    const path = join(directory, `run-${run}.pdb`);
    copyFileSync(source, path);
    const start = performance.now();
    const db = pocketDb(path);
    const elapsed = performance.now() - start;
    db.close();
    if (run > 0) samples.push(elapsed); // run 0 is the warmup
  }

  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

const clean = join(directory, "clean.pdb");
const db = pocketDb(clean);
const other = db.collection("other");
db.collection("items").insertMany(documents(DOCUMENT_COUNT));
db.collection("items").insertMany(documents(BATCH_COUNT));
const batchEnd = db.stats().sizeOnDisk;
other.insertOne({ after: true });
db.close();

const laterWrite = readFileSync(clean).subarray(batchEnd);
truncateSync(clean, batchEnd);

const crashed = join(directory, "crashed.pdb");
copyFileSync(clean, crashed);
truncateSync(crashed, batchEnd - COMMIT_BYTES);

const abandoned = join(directory, "abandoned.pdb");
copyFileSync(crashed, abandoned);
appendFileSync(abandoned, laterWrite);

const sizeMiB = statSync(clean).size / 1024 / 1024;
const warn = console.warn;
console.warn = () => {}; // recovery warnings are expected here

const rows: Array<[string, number]> = [
  ["open, clean", medianOpenMs(clean)],
  ["open, crash mid-batch", medianOpenMs(crashed)],
  ["open, writes after an abandoned batch", medianOpenMs(abandoned)]
];

console.warn = warn;
rmSync(directory, { recursive: true, force: true });

console.log(
  `Recovery benchmark — Node.js ${process.version}, ${DOCUMENT_COUNT} documents + batch of ${BATCH_COUNT}, ` +
  `${sizeMiB.toFixed(1)} MiB, median of ${runs} runs`
);
for (const [label, ms] of rows) {
  console.log(`  ${label.padEnd(40)} ${ms.toFixed(1)} ms`);
}
