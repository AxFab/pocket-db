/**
 * File-lock micro-benchmark.
 *
 * Measures the cost of the lock acquisition paths that `open()` goes through,
 * in isolation (no database file is created). Complements `bench.ts`, which
 * compares storage operations across engines.
 *
 * Cases:
 * - `acquire + release (fresh)`: no lock file exists (the common path).
 * - `reclaim stale (legacy, dead PID)`: a PID-only lock whose PID is dead.
 * - `reclaim stale (self PID, restart)`: a `pid:hostname` lock with our own PID
 *   and an empty registry (the Docker-restart case this fix is about).
 *   Skipped on versions of the lock that predate the registry.
 * - `parse (pid:hostname)` / `parse (legacy)`: the pure content parser.
 *   Skipped on versions that predate it.
 *
 * The cases are looked up dynamically so the same script can be run against a
 * previous revision of `file-lock.ts` to obtain a "before" baseline.
 *
 * Usage:
 *   npm run bench:lock
 *   npm run bench:lock -- --runs=9   # median of 9 runs (default 7)
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import * as lockModule from "../src/storage/file-lock.js";

const { FileLock } = lockModule;
const parseLockContent = (lockModule as { parseLockContent?: (content: string) => unknown })
  .parseLockContent;

const ITERATIONS = 5_000;
const PARSE_ITERATIONS = 1_000_000;

const runsArg = process.argv.find((arg) => arg.startsWith("--runs="));
const runs = runsArg ? Number.parseInt(runsArg.slice("--runs=".length), 10) : 7;

/** A PID that is guaranteed dead: the PID of a child process that already exited. */
const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;

const directory = mkdtempSync(join(tmpdir(), "pocket-db-lock-bench-"));
const dbPath = join(directory, "bench.pdb");
const lockPath = `${dbPath}.lock`;

/** Median ops/sec of `runs` timed batches of `iterations` calls to `fn`. */
function measure(iterations: number, fn: () => void): number {
  for (let i = 0; i < Math.min(iterations / 10, 500); i++) fn(); // warmup
  const samples: number[] = [];
  for (let run = 0; run < runs; run++) {
    const start = performance.now();
    for (let i = 0; i < iterations; i++) fn();
    samples.push((iterations / (performance.now() - start)) * 1000);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

const rows: Array<[string, number | null]> = [];

rows.push([
  "acquire + release (fresh)",
  measure(ITERATIONS, () => FileLock.acquire(dbPath).release())
]);

rows.push([
  "reclaim stale (legacy, dead PID)",
  measure(ITERATIONS, () => {
    writeFileSync(lockPath, String(deadPid));
    FileLock.acquire(dbPath).release();
  })
]);

if (parseLockContent) {
  // Same-process restart: our PID + hostname in the file, nothing in the registry.
  rows.push([
    "reclaim stale (self PID, restart)",
    measure(ITERATIONS, () => {
      writeFileSync(lockPath, `${process.pid}:${hostname()}`);
      FileLock.acquire(dbPath).release();
    })
  ]);
  rows.push([
    "parse (pid:hostname)",
    measure(PARSE_ITERATIONS, () => void parseLockContent(`${process.pid}:3f9c2a1b7d4e\n`))
  ]);
  rows.push([
    "parse (legacy)",
    measure(PARSE_ITERATIONS, () => void parseLockContent(`${process.pid}\n`))
  ]);
} else {
  rows.push(["reclaim stale (self PID, restart)", null]);
  rows.push(["parse (pid:hostname)", null]);
  rows.push(["parse (legacy)", null]);
}

rmSync(directory, { recursive: true, force: true });

console.log(`File lock benchmark — Node.js ${process.version}, median of ${runs} runs`);
for (const [name, opsPerSecond] of rows) {
  const value = opsPerSecond === null ? "n/a (not supported)" : `${Math.round(opsPerSecond).toLocaleString("en-US")} ops/s`;
  console.log(`  ${name.padEnd(36)} ${value}`);
}
