import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { pocketDb } from "../src/index.js";
import type { Collection, Database } from "../src/index.js";
import { INITIAL_READ_BYTES } from "../src/storage/windowed-reader.js";

/**
 * Cursor and index-backfill reads go through bounded, growing windows in file
 * order (ADR 0021, which supersedes the single span read of ADR 0016 and the
 * limit-based deferral of ADR 0018). These tests instrument the collection's
 * `FileStorage` to check *how much* is read, not only what is returned.
 */

const tempDirectories: string[] = [];

function createTempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "pocket-db-"));
  tempDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function openDb(maxReadBytes?: number): Database {
  const path = join(createTempDirectory(), "test.pdb");
  return pocketDb({ path, ...(maxReadBytes === undefined ? {} : { maxReadBytes }) });
}

interface ReadLog {
  /** `{ offset, length }` of every window read (`readRawBytesInto`). */
  windows: { offset: number; length: number }[];
  /** Offsets of every single-record read (`readOperationAtOffset`). */
  records: number[];
  /** Total bytes read through both paths. */
  bytes: number;
  reset(): void;
}

/**
 * Wraps a collection's internal `FileStorage` with counters for window reads
 * (`readRawBytesInto`) and single-record reads (`readOperationAtOffset`).
 */
function spyOnStorageReads(collection: Collection): ReadLog {
  const storage = (collection as any).storage;
  const log: ReadLog = {
    windows: [],
    records: [],
    bytes: 0,
    reset() {
      this.windows.length = 0;
      this.records.length = 0;
      this.bytes = 0;
    }
  };

  const originalReadRawBytesInto = storage.readRawBytesInto.bind(storage);
  storage.readRawBytesInto = (target: Buffer, offset: number, length: number) => {
    log.windows.push({ offset, length });
    log.bytes += length;
    return originalReadRawBytesInto(target, offset, length);
  };

  const originalReadOperationAtOffset = storage.readOperationAtOffset.bind(storage);
  storage.readOperationAtOffset = (offset: number) => {
    const operation = originalReadOperationAtOffset(offset);
    log.records.push(offset);
    log.bytes += operation.byteLength;
    return operation;
  };

  return log;
}

/** Slack allowed above a window budget: the estimated end of the last record. */
const RECORD_SLACK = 4096;

describe("Cursor windowed reads", () => {
  it("findOne()-style limit(1) on a high-match query reads at most the first window", () => {
    const db = openDb();
    const users = db.collection("users");

    for (let i = 0; i < 5000; i += 1) {
      users.insertOne({ tag: "match", index: i });
    }

    const log = spyOnStorageReads(users);
    const result = users.find({ tag: "match" }).limit(1).next();

    assert.equal(result?.tag, "match");
    assert.ok(log.windows.length <= 1, `expected at most one window, got ${log.windows.length}`);
    assert.ok(log.bytes <= INITIAL_READ_BYTES + RECORD_SLACK, `read ${log.bytes} bytes for one document`);

    db.close();
  });

  it("findOne() (collection method) gets the same small first read", () => {
    const db = openDb();
    const users = db.collection("users");

    for (let i = 0; i < 5000; i += 1) {
      users.insertOne({ tag: "match", index: i });
    }

    const log = spyOnStorageReads(users);
    assert.notEqual(users.findOne({ tag: "match" }), null);
    assert.ok(log.bytes <= INITIAL_READ_BYTES + RECORD_SLACK, `read ${log.bytes} bytes for one document`);

    db.close();
  });

  it("a selective query over scattered records reads only those records, not the span between them", () => {
    const db = openDb();
    const targets = db.collection("targets");
    const filler = db.collection("filler");
    const padding = "x".repeat(70 * 1024); // gap larger than MAX_READ_GAP_BYTES

    for (let i = 0; i < 10; i += 1) {
      targets.insertOne({ k: 7, index: i });
      filler.insertOne({ padding });
    }

    const log = spyOnStorageReads(targets);
    const documents = targets.find({ k: 7 }).toArray();

    assert.equal(documents.length, 10);
    assert.equal(log.windows.length, 0, "isolated records must not be read as windows");
    assert.equal(log.records.length, 10);
    assert.ok(log.bytes < 10 * 1024, `read ${log.bytes} bytes for 10 small documents`);

    db.close();
  });

  it("the same holds when the candidates come from a secondary index", () => {
    const db = openDb();
    const targets = db.collection("targets");
    targets.createIndex("k", { type: "number" });
    const padding = "x".repeat(70 * 1024);

    for (let i = 0; i < 10; i += 1) {
      targets.insertOne({ k: 7, index: i });
      targets.insertOne({ k: 8, padding });
    }

    const log = spyOnStorageReads(targets);
    const documents = targets.find({ k: 7 }).toArray();

    assert.equal(documents.length, 10);
    assert.equal(log.windows.length, 0);
    assert.ok(log.bytes < 10 * 1024, `read ${log.bytes} bytes for 10 small documents`);

    db.close();
  });

  it("a full scan grows its windows from the initial size up to maxReadBytes, never beyond", () => {
    const maxReadBytes = 256 * 1024;
    const db = openDb(maxReadBytes);
    const users = db.collection("users");
    users.insertMany(Array.from({ length: 20000 }, (_, i) => ({ tag: "match", index: i, name: `user-${i}` })));

    const log = spyOnStorageReads(users);
    const documents = users.find({ tag: "match" }).toArray();

    assert.equal(documents.length, 20000);
    assert.ok(log.windows.length > 2, "a scan of several MB must use several windows");
    assert.ok(log.windows[0].length <= INITIAL_READ_BYTES + RECORD_SLACK, "first window starts small");

    for (const window of log.windows) {
      assert.ok(window.length <= maxReadBytes + RECORD_SLACK, `window of ${window.length} bytes exceeds the bound`);
    }

    const largest = Math.max(...log.windows.map((window) => window.length));
    assert.ok(largest > maxReadBytes / 2, "windows must grow toward maxReadBytes");

    db.close();
  });

  it("scanning one of two interleaved collections stays within maxReadBytes per read", () => {
    const maxReadBytes = 16 * 1024;
    const db = openDb(maxReadBytes);
    const a = db.collection("a");
    const b = db.collection("b");

    for (let i = 0; i < 2000; i += 1) {
      a.insertOne({ side: "a", index: i });
      b.insertOne({ side: "b", index: i, extra: "y".repeat(100) });
    }

    const log = spyOnStorageReads(a);
    const documents = a.find({ side: "a" }).toArray();

    assert.equal(documents.length, 2000);
    assert.ok(documents.every((document) => document.side === "a"));

    for (const window of log.windows) {
      assert.ok(window.length <= maxReadBytes + RECORD_SLACK, `window of ${window.length} bytes exceeds the bound`);
    }

    db.close();
  });

  it("updated documents are returned once each, and no part of the file is read twice", () => {
    const db = openDb(32 * 1024);
    const users = db.collection("users");
    const ids = users.insertMany(Array.from({ length: 3000 }, (_, i) => ({ index: i, version: 0 }))).insertedIds;

    // Updates move every third document to the end of the file.
    for (let i = 0; i < ids.length; i += 3) {
      users.updateOne(ids[i], { $set: { version: 1 } });
    }

    const log = spyOnStorageReads(users);
    const documents = users.find({ index: { $gte: 0 } }).toArray();

    assert.equal(documents.length, 3000);
    assert.deepEqual(
      new Set(documents.map((document) => document._id)),
      new Set(ids)
    );
    assert.equal(documents.filter((document) => document.version === 1).length, 1000);

    // Without limit, next() sorts every candidate at once: strictly ascending
    // windows, so no region of the file is read twice.
    for (let i = 1; i < log.windows.length; i += 1) {
      assert.ok(log.windows[i].offset > log.windows[i - 1].offset, "toArray() must read windows in file order");
    }

    // count() sorts all candidates in its own pass: strictly ascending windows.
    log.reset();
    assert.equal(users.find({ version: 1 }).count(), 1000);

    for (let i = 1; i < log.windows.length; i += 1) {
      assert.ok(log.windows[i].offset > log.windows[i - 1].offset, "count() must read windows in file order");
    }

    db.close();
  });

  it("findOne() on a large collection sorts only a small first batch of candidates", () => {
    const db = openDb();
    const users = db.collection("users");
    users.insertMany(Array.from({ length: 20000 }, (_, i) => ({ tag: "match", index: i })));

    const cursor = users.find({ tag: "match" }).limit(1);
    assert.notEqual(cursor.next(), null);
    assert.ok((cursor as any).ordered.length <= 64, "only the first sort batch is ordered");

    db.close();
  });

  it("match-all skip() pages are snapshot slices: no overlap, no gap, no sort of skipped candidates", () => {
    const db = openDb(4096);
    const users = db.collection("users");
    const ids = users.insertMany(Array.from({ length: 1000 }, (_, i) => ({ index: i }))).insertedIds;

    // Updates move documents in the file but not in the snapshot (insertion order).
    for (let i = 0; i < ids.length; i += 7) {
      users.updateOne(ids[i], { $set: { touched: true } });
    }

    const seen = new Set<string>();

    for (let page = 0; page < 10; page += 1) {
      const cursor = users.find().skip(page * 100).limit(100);
      const documents = cursor.toArray();
      assert.equal(documents.length, 100);
      // Batches of 64 then 128 cover limit(100); skipped candidates are never sorted.
      assert.ok((cursor as any).ordered.length <= 64 + 128, "skipped candidates must not be sorted");

      for (const document of documents) {
        assert.ok(!seen.has(document._id as string), "pages must not overlap");
        seen.add(document._id as string);
      }
    }

    assert.equal(seen.size, 1000);
    db.close();
  });

  it("count() is independent of how far next() has gone", () => {
    const db = openDb(4096);
    const users = db.collection("users");
    users.insertMany(Array.from({ length: 300 }, (_, i) => ({ tag: i % 3 === 0 ? "a" : "b", index: i })));

    const cursor = users.find({ tag: "a" }).skip(10).limit(5);
    assert.equal(cursor.toArray().length, 5);
    assert.equal(cursor.count(), 100);

    const matchAll = users.find().skip(250);
    assert.equal(matchAll.toArray().length, 50);
    assert.equal(matchAll.count(), 300);

    db.close();
  });

  it("count() reads every candidate through bounded windows, ignoring limit", () => {
    const maxReadBytes = 16 * 1024;
    const db = openDb(maxReadBytes);
    const users = db.collection("users");
    users.insertMany(Array.from({ length: 2000 }, (_, i) => ({ tag: i % 2 === 0 ? "even" : "odd", index: i })));

    const log = spyOnStorageReads(users);
    assert.equal(users.find({ tag: "even" }).limit(1).count(), 1000);

    for (const window of log.windows) {
      assert.ok(window.length <= maxReadBytes + RECORD_SLACK);
    }

    db.close();
  });

  it("sort() with limit returns the right document after reading every match", () => {
    const db = openDb(16 * 1024);
    const users = db.collection("users");
    users.insertMany(Array.from({ length: 2000 }, (_, i) => ({ tag: "match", index: i })));

    const documents = users.find({ tag: "match" }).sort({ index: -1 }).limit(1).toArray();

    assert.equal(documents.length, 1);
    assert.equal(documents[0].index, 1999);

    db.close();
  });

  it("a limit(1) query with no match scans with bounded windows instead of one span read", () => {
    const maxReadBytes = 16 * 1024;
    const db = openDb(maxReadBytes);
    const users = db.collection("users");
    users.insertMany(Array.from({ length: 2000 }, (_, i) => ({ tag: "match", index: i })));

    const log = spyOnStorageReads(users);
    assert.equal(users.find({ tag: "nonexistent" }).limit(1).next(), null);

    for (const window of log.windows) {
      assert.ok(window.length <= maxReadBytes + RECORD_SLACK);
    }

    const storageSize = (users as any).storage.size as number;
    // Only the tail of the very last record may be read twice (its end is
    // estimated when the last window is planned).
    assert.ok(log.bytes <= storageSize + RECORD_SLACK, `read ${log.bytes} bytes from a ${storageSize}-byte file`);

    db.close();
  });

  it("returns correct results across skip + limit combinations", () => {
    const db = openDb(4096);
    const users = db.collection("users");
    users.insertMany(Array.from({ length: 50 }, (_, i) => ({ tag: i % 5 === 0 ? "other" : "match", index: i })));

    const all = users.find({ tag: "match" }).toArray().map((document) => document.index);
    const page = users.find({ tag: "match" }).skip(2).limit(3).toArray().map((document) => document.index);
    const matchAllPage = users.find().skip(10).limit(5).toArray();

    assert.equal(all.length, 40);
    assert.deepEqual(page, all.slice(2, 5), "skip/limit slice the same order within one data state");
    assert.equal(matchAllPage.length, 5);

    db.close();
  });

  it("createIndex() on a populated collection backfills through bounded windows", () => {
    const maxReadBytes = 8 * 1024;
    const db = openDb(maxReadBytes);
    const users = db.collection("users");
    users.insertMany(Array.from({ length: 3000 }, (_, i) => ({ role: `role-${i % 10}`, index: i })));

    const log = spyOnStorageReads(users);
    users.createIndex("role", { type: "string" });

    assert.ok(log.windows.length > 1);

    for (const window of log.windows) {
      assert.ok(window.length <= maxReadBytes + RECORD_SLACK);
    }

    assert.equal(users.countDocuments({ role: "role-3" }), 300);

    db.close();
  });

  it("indexes stay correct after compact() refreshes them through windows", () => {
    const db = openDb(4096);
    const users = db.collection("users");
    users.createIndex("role", { type: "string" });
    const ids = users.insertMany(Array.from({ length: 1000 }, (_, i) => ({ role: `role-${i % 4}`, index: i }))).insertedIds;

    for (let i = 0; i < ids.length; i += 2) {
      users.deleteOne(ids[i]);
    }

    db.compact();

    assert.equal(users.countDocuments({ role: "role-1" }), 250);
    assert.equal(users.countDocuments({ role: "role-0" }), 0);

    db.close();
  });
});

describe("maxReadBytes open option", () => {
  it("rejects a non-positive or non-integer value and releases the lock", () => {
    const path = join(createTempDirectory(), "test.pdb");

    for (const maxReadBytes of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => pocketDb({ path, maxReadBytes }), /maxReadBytes/);
    }

    // The failed opens must not leave the file locked.
    pocketDb({ path }).close();
  });

  it("a very small value still returns correct results (single records read on their own)", () => {
    const db = openDb(1);
    const users = db.collection("users");
    users.insertMany(Array.from({ length: 100 }, (_, i) => ({ index: i })));

    assert.equal(users.find({ index: { $gte: 50 } }).toArray().length, 50);
    db.close();

    // Replay also uses maxReadBytes as its window: reopen with the same value.
    const reopened = pocketDb({ path: (db as any).storage.path, maxReadBytes: 1 });
    assert.equal(reopened.collection("users").countDocuments(), 100);
    reopened.close();
  });
});
