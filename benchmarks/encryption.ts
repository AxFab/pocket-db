/**
 * At-rest encryption benchmark (pocket-db only) — ADR 0025.
 *
 * Runs the same workload on a plain database and on an encrypted one
 * (AES-256-GCM per record, raw 32-byte key so no scrypt cost is mixed into
 * the timings) and reports both side by side with the relative overhead:
 *
 * - **writes**: `insertOne` one by one, and `insertMany` in one batch;
 * - **open**: replay of the whole log + index backfill (every record is
 *   decrypted and authenticated on an encrypted file);
 * - **payload reads**: `findOne` by `_id` (single-record read), an indexed
 *   range query (windowed reads of scattered records) and a full scan;
 * - **maintenance**: in-place `compact()` (moved records are sealed again)
 *   and `cloneToFile()`;
 * - **file size** (28 bytes of nonce + tag per record, plus 68 bytes of header).
 *
 * It also reports the one-time cost of opening with a passphrase (scrypt,
 * N=2^17, r=8, p=1), separately, since it does not depend on the data.
 *
 * Usage:
 *   npm run bench:encryption --workspace benchmarks
 *   npm run bench:encryption --workspace benchmarks -- --runs=9 --docs=100000
 */
import { copyFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pocketDb, type Database, type OpenOptions } from "../src/index.js";

function numberArg(name: string, fallback: number): number {
  const arg = process.argv.find((value) => value.startsWith(`--${name}=`));
  return arg ? Number.parseInt(arg.slice(name.length + 3), 10) : fallback;
}

const runs = numberArg("runs", 5);
const DOCUMENT_COUNT = numberArg("docs", 50_000);
const INSERT_ONE_COUNT = Math.min(10_000, DOCUMENT_COUNT);
const FIND_BY_ID_ITERATIONS = 5_000;
/** Every `UPDATE_EVERY`-th document is updated once before compaction. */
const UPDATE_EVERY = 3;

const directory = mkdtempSync(join(tmpdir(), "pocket-db-encryption-bench-"));
let fileCounter = 0;

/** Fresh path in the benchmark directory. */
function nextPath(label: string): string {
  return join(directory, `${label}-${fileCounter++}.pdb`);
}

/** Median of `runs` timings (milliseconds) of `fn`, after one warmup call. */
function medianMs(fn: () => void, iterations = runs): number {
  fn();
  const samples: number[] = [];
  for (let run = 0; run < iterations; run++) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

/** Synthetic genealogy-like document (~250 bytes of JSON). */
function makeDocument(i: number): Record<string, unknown> {
  return {
    seq: i,
    surname: `Surname-${i % 997}`,
    given: `Given-${i}`,
    birthYear: 1700 + (i % 300),
    place: `Parish of Saint-${i % 431}`,
    notes: "x".repeat(120)
  };
}

const DOCUMENTS = Array.from({ length: DOCUMENT_COUNT }, (_, i) => makeDocument(i));

interface Variant {
  label: string;
  options: Omit<OpenOptions, "path">;
}

const variants: Variant[] = [
  { label: "plain", options: { durability: "relaxed" } },
  { label: "encrypted", options: { durability: "relaxed", encryptionKey: randomBytes(32) } }
];

/** Builds the reference database of a variant: indexed collection, all documents. */
function buildDatabase(variant: Variant): { path: string; ids: string[] } {
  const path = nextPath(`${variant.label}-source`);
  const db = pocketDb(path, variant.options);
  const people = db.collection("people");
  people.createIndex("birthYear", { type: "number" });
  const { insertedIds } = people.insertMany(DOCUMENTS);
  db.close();
  return { path, ids: insertedIds };
}

type Row = { label: string; values: number[]; unit: string };
const rows: Row[] = [];

function record(label: string, unit: string, measure: (variant: Variant) => number): void {
  rows.push({ label, unit, values: variants.map(measure) });
}

const sources = new Map(variants.map((variant) => [variant.label, buildDatabase(variant)]));

/** Opens the reference database of `variant` (read-only use). */
function openSource(variant: Variant): Database {
  return pocketDb(sources.get(variant.label)!.path, variant.options);
}

// --- writes ------------------------------------------------------------------

record(`insertOne x${INSERT_ONE_COUNT}`, "ms", (variant) =>
  medianMs(() => {
    const db = pocketDb(nextPath(`${variant.label}-insert-one`), variant.options);
    const c = db.collection("people");
    for (let i = 0; i < INSERT_ONE_COUNT; i++) c.insertOne(DOCUMENTS[i]);
    db.close();
  })
);

record(`insertMany (${DOCUMENT_COUNT})`, "ms", (variant) =>
  medianMs(() => {
    const db = pocketDb(nextPath(`${variant.label}-insert-many`), variant.options);
    db.collection("people").insertMany(DOCUMENTS);
    db.close();
  })
);

// --- open: replay + index backfill ---------------------------------------------

record("open (replay + index backfill)", "ms", (variant) =>
  medianMs(() => openSource(variant).close())
);

// --- payload reads -------------------------------------------------------------

record(`findOne by _id x${FIND_BY_ID_ITERATIONS}`, "ms", (variant) => {
  const { ids } = sources.get(variant.label)!;
  const db = openSource(variant);
  const c = db.collection("people");
  const elapsed = medianMs(() => {
    for (let i = 0; i < FIND_BY_ID_ITERATIONS; i++) c.findOne({ _id: ids[(i * 7919) % ids.length] });
  });
  db.close();
  return elapsed;
});

record("indexed range (birthYear 1800-1809)", "ms", (variant) => {
  const db = openSource(variant);
  const c = db.collection("people");
  const elapsed = medianMs(() => c.find({ birthYear: { $gte: 1800, $lt: 1810 } }).toArray());
  db.close();
  return elapsed;
});

record("full scan find({}).toArray()", "ms", (variant) => {
  const db = openSource(variant);
  const c = db.collection("people");
  const elapsed = medianMs(() => c.find({}).toArray());
  db.close();
  return elapsed;
});

// --- maintenance -----------------------------------------------------------------

record(`compact() (1/${UPDATE_EVERY} updated)`, "ms", (variant) => {
  // compact() mutates its file: each run compacts its own prepared copy.
  const samples: number[] = [];
  for (let run = 0; run <= runs; run++) {
    const path = nextPath(`${variant.label}-compact`);
    copyFileSync(sources.get(variant.label)!.path, path);
    const db = pocketDb(path, variant.options);
    const c = db.collection("people");
    const { ids } = sources.get(variant.label)!;
    for (let i = 0; i < ids.length; i += UPDATE_EVERY) c.updateOne(ids[i], { $set: { updated: true } });
    const start = performance.now();
    db.compact();
    const elapsed = performance.now() - start;
    db.close();
    if (run > 0) samples.push(elapsed);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
});

record("cloneToFile()", "ms", (variant) => {
  const db = openSource(variant);
  const elapsed = medianMs(() => db.cloneToFile(nextPath(`${variant.label}-clone`)));
  db.close();
  return elapsed;
});

record("file size", "MiB", (variant) => statSync(sources.get(variant.label)!.path).size / 1024 / 1024);

// --- passphrase KDF (one-time cost per open) ---------------------------------------

const passphrasePath = nextPath("passphrase");
pocketDb(passphrasePath, { encryptionKey: "correct horse battery staple" }).close();
const scryptOpenMs = medianMs(
  () => pocketDb(passphrasePath, { encryptionKey: "correct horse battery staple" }).close(),
  3
);

rmSync(directory, { recursive: true, force: true });

// --- report ------------------------------------------------------------------------

console.log(
  `Encryption benchmark — Node.js ${process.version}, ${DOCUMENT_COUNT} documents, ` +
  `median of ${runs} runs (raw 32-byte key, AES-256-GCM)`
);
console.log(`  ${"case".padEnd(40)} ${"plain".padStart(12)} ${"encrypted".padStart(12)} ${"overhead".padStart(10)}`);
for (const { label, values, unit } of rows) {
  const [plain, encrypted] = values;
  const overhead = `${encrypted >= plain ? "+" : ""}${(((encrypted - plain) / plain) * 100).toFixed(0)}%`;
  console.log(
    `  ${label.padEnd(40)} ${`${plain.toFixed(1)} ${unit}`.padStart(12)} ` +
    `${`${encrypted.toFixed(1)} ${unit}`.padStart(12)} ${overhead.padStart(10)}`
  );
}
console.log(`  ${"open of an empty file, passphrase (scrypt)".padEnd(40)} ${`${scryptOpenMs.toFixed(0)} ms`.padStart(25)} (one-time KDF cost per open)`);
