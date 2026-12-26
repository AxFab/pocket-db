import { mkdtempSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { pocketDb, type Collection, type Database } from "../src/index.js";
import { TRANSACTION_BEGIN_OPERATION } from "../src/storage/constants.js";
import { FileStorage } from "../src/storage/file-storage.js";

/** Size of a `txnb`/`txnc` record: identifier, length and CRC32, no payload. */
const MARKER_BYTES = 12;

const tempDirectories: string[] = [];
let warnings: string[] = [];

function createPath(): string {
  const directory = mkdtempSync(join(tmpdir(), "pocket-db-"));
  tempDirectories.push(directory);
  return join(directory, "test.pdb");
}

beforeEach(() => {
  warnings = [];
  mock.method(console, "warn", (message: string) => warnings.push(message));
});

afterEach(() => {
  mock.restoreAll();
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Opens `path`, runs `body`, closes the database whatever happens. */
function session<T>(path: string, body: (db: Database) => T): T {
  const db = pocketDb(path);
  try {
    return body(db);
  } finally {
    db.close();
  }
}

/** Sorted `n` values of the `items` collection. */
function values(db: Database, name = "items"): unknown[] {
  return db.collection(name).find().toArray().map((document) => document.n).sort();
}

const batches: Record<string, (items: Collection) => void> = {
  insertMany: (items) => items.insertMany([{ n: 7 }, { n: 8 }]),
  updateMany: (items) => items.updateMany({}, { $inc: { n: 5 } }),
  deleteMany: (items) => items.deleteMany({})
};

/**
 * Creates a file with `items` = 1, 2, 3 and `others` = 1, then runs a batch
 * and cuts `cutBytes` from the end of the file, as a crash would.
 * @returns The file path and its size just before the batch.
 */
function crashDuring(batch: string, cutBytes: number): { path: string; sizeBefore: number } {
  const path = createPath();
  const sizeBefore = session(path, (db) => {
    db.collection("others").insertOne({ n: 1 });
    db.collection("items").insertMany([{ n: 1 }, { n: 2 }, { n: 3 }]);
    const { sizeOnDisk } = db.stats();
    batches[batch](db.collection("items"));
    return sizeOnDisk;
  });
  truncateSync(path, statSync(path).size - cutBytes);
  return { path, sizeBefore };
}

/**
 * Appends to `path` the records `write` produces, without opening `path`: this
 * is what a 0.2.1 session left after an abandoned batch. `write` runs on
 * `basePath`, the file without the batch, because that is the state the old
 * replay showed. `basePath` is restored afterwards.
 */
function appendLegacySession(path: string, basePath: string, write: (db: Database) => void): void {
  const base = FileStorage.open(basePath);
  const start = base.size;
  base.close();
  session(basePath, write);

  const written = FileStorage.open(basePath);
  const bytes = written.readRawBytes(start, written.size - start);
  written.truncateTo(start);
  written.close();

  const target = FileStorage.open(path);
  target.writeRawAt(target.size, bytes);
  target.close();
}

/** Appends an abandoned batch: the records of `write` after a lone `txnb`. */
function appendAbandonedBatch(path: string, basePath: string, write: (db: Database) => void): void {
  const target = FileStorage.open(path);
  target.appendOperation(TRANSACTION_BEGIN_OPERATION, Buffer.alloc(0));
  target.close();
  appendLegacySession(path, basePath, write);
}

/** Two identical files: the one under test, and the base old sessions saw. */
function createLegacyPair(setup: (db: Database) => void): { path: string; base: string } {
  const base = createPath();
  session(base, setup);
  const path = createPath();
  const source = FileStorage.open(base);
  const target = FileStorage.open(path);
  target.writeRawAt(0, source.readRawBytes(0, source.size));
  source.close();
  target.close();
  return { path, base };
}

describe("crash in the middle of a batch", () => {
  // Cut the commit exactly, tear it, and tear the last record of the batch.
  for (const batch of Object.keys(batches)) {
    for (const cutBytes of [MARKER_BYTES, 5, MARKER_BYTES + 6]) {
      it(`${batch}, ${cutBytes} bytes missing: discards the batch and keeps later writes`, () => {
        const { path, sizeBefore } = crashDuring(batch, cutBytes);

        session(path, (db) => {
          assert.equal(db.recovered, true);
          assert.equal(db.stats().sizeOnDisk, sizeBefore);
          assert.deepEqual(values(db), [1, 2, 3]);
          db.collection("items").insertOne({ n: 4 });
        });
        assert.equal(warnings.length, 1);

        session(path, (db) => {
          assert.equal(db.recovered, false);
          assert.deepEqual(values(db), [1, 2, 3, 4]);
          db.collection("items").insertMany([{ n: 5 }, { n: 6 }]);
        });

        session(path, (db) => assert.deepEqual(values(db), [1, 2, 3, 4, 5, 6]));
        assert.equal(warnings.length, 1);
      });
    }
  }

  it("discards a batch that only wrote its txnb", () => {
    const path = createPath();
    session(path, (db) => db.collection("items").insertOne({ n: 1 }));
    const storage = FileStorage.open(path);
    storage.appendOperation(TRANSACTION_BEGIN_OPERATION, Buffer.alloc(0));
    storage.close();

    session(path, (db) => {
      assert.equal(db.recovered, true);
      db.collection("items").insertOne({ n: 2 });
    });
    session(path, (db) => assert.deepEqual(values(db), [1, 2]));
  });
});

describe("batch that throws while writing", () => {
  it("rolls the file back when a document cannot be encoded", () => {
    const path = createPath();
    session(path, (db) => {
      const items = db.collection("items");
      items.insertOne({ n: 1 });
      const { sizeOnDisk } = db.stats();

      assert.throws(() => items.insertMany([{ n: 2 }, { n: 3n }]), /BigInt/);
      assert.equal(db.stats().sizeOnDisk, sizeOnDisk);
      assert.equal(statSync(path).size, sizeOnDisk);
      assert.deepEqual(values(db), [1]);

      items.insertOne({ n: 4 });
      items.insertMany([{ n: 5 }]);
    });

    session(path, (db) => {
      assert.equal(db.recovered, false);
      assert.deepEqual(values(db), [1, 4, 5]);
    });
  });

  it("rolls the file back when an append fails", () => {
    const path = createPath();
    session(path, (db) => {
      const items = db.collection("items");
      items.insertMany([{ n: 1 }, { n: 2 }]);

      const append = FileStorage.prototype.appendOperation;
      let calls = 0;
      mock.method(FileStorage.prototype, "appendOperation", function (this: FileStorage, id: Buffer, payload: Buffer) {
        calls += 1;
        if (calls === 3) throw new Error("ENOSPC");
        return append.call(this, id, payload);
      });
      assert.throws(() => items.deleteMany({}), /ENOSPC/);
      mock.restoreAll();

      items.insertOne({ n: 3 });
    });

    session(path, (db) => assert.deepEqual(values(db), [1, 2, 3]));
  });
});

describe("files where 0.2.1 or earlier wrote after an uncommitted batch", () => {
  const insertBatch = (db: Database): void => {
    db.collection("items").insertOne({ n: 8 });
    db.collection("items").insertOne({ n: 9 });
  };

  it("applies later writes from the first one that cannot belong to the batch", () => {
    const { path, base } = createLegacyPair((db) => {
      db.collection("others").insertOne({ n: 1 });
      db.collection("items").insertOne({ n: 1 });
    });
    appendAbandonedBatch(path, base, insertBatch);
    appendLegacySession(path, base, (db) => {
      db.collection("others").insertOne({ n: 2 });
      db.collection("items").insertOne({ n: 2 });
    });

    const sizeBefore = statSync(path).size;
    session(path, (db) => {
      assert.equal(db.recovered, false);
      assert.equal(statSync(path).size, sizeBefore);
      assert.deepEqual(values(db), [1, 2]);
      assert.deepEqual(values(db, "others"), [1, 2]);
      db.collection("items").insertOne({ n: 3 });
    });
    assert.match(warnings[0], /skipped an uncommitted batch/);

    // Same result on the next open, and compact() removes the batch for good.
    session(path, (db) => {
      assert.deepEqual(values(db), [1, 2, 3]);
      db.compact();
    });
    warnings = [];
    session(path, (db) => assert.deepEqual(values(db), [1, 2, 3]));
    assert.deepEqual(warnings, []);
  });

  it("opens a file where a committed batch follows the abandoned one", () => {
    const { path, base } = createLegacyPair((db) => db.collection("items").insertOne({ n: 1 }));
    appendAbandonedBatch(path, base, insertBatch);
    appendLegacySession(path, base, (db) => db.collection("items").insertMany([{ n: 2 }, { n: 3 }]));

    session(path, (db) => assert.deepEqual(values(db), [1, 2, 3]));
  });

  it("truncates consecutive abandoned batches together", () => {
    const { path, base } = createLegacyPair((db) => db.collection("items").insertOne({ n: 1 }));
    const sizeBefore = statSync(path).size;
    for (let i = 0; i < 3; i += 1) appendAbandonedBatch(path, base, insertBatch);

    session(path, (db) => {
      assert.equal(db.recovered, true);
      assert.equal(statSync(path).size, sizeBefore);
      db.collection("items").insertOne({ n: 2 });
    });
    session(path, (db) => assert.deepEqual(values(db), [1, 2]));
  });

  it("tolerates two sessions dropping the same collection and index", () => {
    const { path, base } = createLegacyPair((db) => {
      db.collection("others").insertOne({ n: 1 });
      db.collection("items").insertOne({ n: 1 });
      db.collection("items").createIndex("n", { type: "number" });
    });
    appendAbandonedBatch(path, base, insertBatch);
    for (let i = 0; i < 2; i += 1) {
      appendLegacySession(path, base, (db) => {
        db.collection("others").drop();
        db.collection("items").dropIndex("n");
      });
    }

    session(path, (db) => {
      assert.deepEqual(db.getCollections(), ["items"]);
      assert.deepEqual(db.collection("items").getIndexes(), []);
      assert.deepEqual(values(db), [1]);
    });
  });

  it("keeps the latest document when later sessions reused a unique value", () => {
    const { path, base } = createLegacyPair((db) => {
      db.collection("others").insertOne({ n: 1 });
      db.collection("items").createIndex("n", { type: "number", unique: true });
    });
    appendAbandonedBatch(path, base, insertBatch);
    for (const by of ["first", "second"]) {
      appendLegacySession(path, base, (db) => {
        db.collection("others").insertOne({ n: 2 });
        db.collection("items").insertOne({ n: 5, by });
      });
    }

    session(path, (db) => {
      assert.deepEqual(db.collection("items").find().toArray().map((document) => document.by), ["second"]);
      db.collection("items").deleteOne({ n: 5 });
    });
    assert.match(warnings.join("\n"), /deleted 1 older document/);

    // The deletion was written to the log: the older document does not return.
    session(path, (db) => assert.deepEqual(values(db), []));
  });

  it("still refuses a commit without a begin", () => {
    const path = createPath();
    session(path, (db) => db.collection("items").insertMany([{ n: 1 }]));
    const storage = FileStorage.open(path);
    storage.appendOperation(Buffer.from("txnc"), Buffer.alloc(0));
    storage.close();
    assert.throws(() => pocketDb(path), /commit without begin/);
  });
});
