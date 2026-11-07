import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { pocketDb } from "../src/index.js";
import type { Collection, Database } from "../src/index.js";
import { CREATE_INDEX_OPERATION, PUT_DOCUMENT_OPERATION } from "../src/storage/constants.js";
import { createObjectId } from "../src/storage/document-id.js";
import { encodePutDocumentPayload } from "../src/storage/document-operation.js";
import type { DocumentEncoder } from "../src/storage/encoding/document-encoder.js";
import { FileStorage } from "../src/storage/file-storage.js";
import { encodeCreateIndexPayload } from "../src/storage/index-operation.js";

/**
 * ADR 0021, decision 3: replay registers index definitions without populating
 * them and decodes no document; every collection with indexes is then read
 * once, at the end of replay, to build all its indexes.
 *
 * The central check: the contents of every index after a reopen are exactly
 * the contents maintained incrementally at runtime, before the close.
 */

const tempDirectories: string[] = [];

function createTempPath(): string {
  const directory = mkdtempSync(join(tmpdir(), "pocket-db-"));
  tempDirectories.push(directory);
  return join(directory, "test.pdb");
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * Serialises every secondary index of a collection: definition plus, per key,
 * the sorted `id@offset` candidates. Two snapshots are equal only if the
 * indexes hold exactly the same entries.
 */
function indexSnapshot(collection: Collection): unknown {
  const manager = (collection as any).indexManager;
  const indexes = (manager.indexesByField as Map<string, any>);

  return [...indexes.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([field, index]) => ({
      field,
      definition: index.definition,
      entries: [...(index.values as Map<unknown, Map<string, { id: string; offset: number }>>).entries()]
        .map(([key, candidates]) => [
          JSON.stringify(key),
          [...candidates.values()].map((candidate) => `${candidate.id}@${candidate.offset}`).sort()
        ])
        .sort(([a], [b]) => String(a).localeCompare(String(b)))
    }));
}

function databaseSnapshot(db: Database): unknown {
  return db.getCollections().sort().map((name) => ({ name, indexes: indexSnapshot(db.collection(name)) }));
}

/** Runs `build` on a fresh database, then checks a reopen rebuilds identical indexes. */
function assertReopenRebuildsSameIndexes(build: (db: Database) => void): void {
  const path = createTempPath();
  const db = pocketDb({ path });
  build(db);
  const before = databaseSnapshot(db);
  db.close();

  const reopened = pocketDb({ path });
  const after = databaseSnapshot(reopened);
  reopened.close();

  assert.deepEqual(after, before);
}

describe("index backfill at the end of replay", () => {
  it("index created after the documents, then updates and deletes", () => {
    assertReopenRebuildsSameIndexes((db) => {
      const users = db.collection("users");
      const ids = users.insertMany(Array.from({ length: 200 }, (_, i) => ({ role: `r${i % 7}`, age: i % 50 }))).insertedIds;
      users.createIndex("role", { type: "string" });
      users.createIndex("age", { type: "number" });

      for (let i = 0; i < ids.length; i += 3) users.updateOne(ids[i], { $set: { role: "updated", age: 99 } });
      for (let i = 1; i < ids.length; i += 5) users.deleteOne(ids[i]);
    });
  });

  it("index created before the documents, with batches", () => {
    assertReopenRebuildsSameIndexes((db) => {
      const users = db.collection("users");
      users.createIndex("role", { type: "string" });
      users.insertMany(Array.from({ length: 100 }, (_, i) => ({ role: `r${i % 4}` })));
      users.updateMany({ role: "r1" }, { $set: { role: "r9" } });
      users.deleteMany({ role: "r2" });
      users.insertOne({ role: "late" });
    });
  });

  it("dropped then re-created index with another type, next to another index", () => {
    assertReopenRebuildsSameIndexes((db) => {
      const items = db.collection("items");
      items.insertMany(Array.from({ length: 50 }, (_, i) => ({ code: i % 2 === 0 ? `c${i}` : i, name: `n${i}` })));
      items.createIndex("code", { type: "string" });
      items.createIndex("name", { type: "string" });
      items.dropIndex("code");
      items.createIndex("code", { type: "number" });
      items.insertOne({ code: 1000, name: "after" });
    });
  });

  it("partial index with documents moving in and out of the filter", () => {
    assertReopenRebuildsSameIndexes((db) => {
      const users = db.collection("users");
      const ids = users.insertMany(Array.from({ length: 60 }, (_, i) => ({ email: `u${i}@x`, deleted: i % 3 === 0 }))).insertedIds;
      users.createIndex("email", { type: "string", unique: true, partialFilterExpression: { deleted: false } });

      for (let i = 0; i < ids.length; i += 4) users.updateOne(ids[i], { $set: { deleted: !(i % 3 === 0) } });
    });
  });

  it("multikey index over arrays that change", () => {
    assertReopenRebuildsSameIndexes((db) => {
      const posts = db.collection("posts");
      posts.createIndex("tags", { type: "string" });
      const ids = posts.insertMany(Array.from({ length: 40 }, (_, i) => ({ tags: [`t${i % 3}`, `t${i % 5}`] }))).insertedIds;

      for (let i = 0; i < ids.length; i += 2) posts.updateOne(ids[i], { $push: { tags: "extra" } });
      for (let i = 1; i < ids.length; i += 6) posts.updateOne(ids[i], { $set: { tags: [] } });
    });
  });

  it("collection dropped and re-created under the same name", () => {
    assertReopenRebuildsSameIndexes((db) => {
      const first = db.collection("things");
      first.createIndex("k", { type: "number" });
      first.insertMany([{ k: 1 }, { k: 2 }]);
      first.drop();

      const second = db.collection("things");
      second.insertMany([{ k: 3 }, { k: 4 }]);
      second.createIndex("k", { type: "number" });
    });
  });

  it("after compact()", () => {
    assertReopenRebuildsSameIndexes((db) => {
      const users = db.collection("users");
      users.createIndex("role", { type: "string" });
      const ids = users.insertMany(Array.from({ length: 100 }, (_, i) => ({ role: `r${i % 3}` }))).insertedIds;
      for (let i = 0; i < ids.length; i += 2) users.updateOne(ids[i], { $set: { role: "moved" } });
      db.compact();
    });
  });

  it("reads each live document of indexed collections once, whatever the number of indexes", () => {
    const path = createTempPath();
    const db = pocketDb({ path });
    const users = db.collection("users");
    users.insertMany(Array.from({ length: 3000 }, (_, i) => ({ role: `r${i % 10}`, age: i % 80, city: `c${i % 30}` })));
    users.createIndex("role", { type: "string" });
    users.createIndex("age", { type: "number" });
    users.createIndex("city", { type: "string" });
    db.close();

    // Spy on the prototype: the storage instance is created inside open().
    const proto = FileStorage.prototype as any;
    const originalInto = proto.readRawBytesInto;
    const originalRecord = proto.readOperationAtOffset;
    let bytes = 0;
    let fileSize = 0;

    proto.readRawBytesInto = function (target: Buffer, offset: number, length: number) {
      bytes += length;
      fileSize = this.size;
      return originalInto.call(this, target, offset, length);
    };
    proto.readOperationAtOffset = function (offset: number) {
      const operation = originalRecord.call(this, offset);
      bytes += operation.byteLength;
      return operation;
    };

    try {
      const reopened = pocketDb({ path });
      reopened.close();
    } finally {
      proto.readRawBytesInto = originalInto;
      proto.readOperationAtOffset = originalRecord;
    }

    // Three indexes rebuilt per idx1 would read the documents three times.
    assert.ok(bytes > 0);
    assert.ok(bytes <= fileSize, `backfill read ${bytes} bytes from a ${fileSize}-byte file`);
  });

  it("fails open() on a unique conflict found by the backfill, and releases the file", () => {
    const path = createTempPath();
    const db = pocketDb({ path });
    const users = db.collection("users");
    users.insertMany([{ email: "same@x" }, { email: "same@x" }]);
    const collectionId = Buffer.from((users as any).id);
    db.close();

    // A unique idx1 over conflicting documents can only be written outside the
    // normal write path (createIndex() would refuse it).
    const storage = FileStorage.open(path);
    storage.appendOperation(
      CREATE_INDEX_OPERATION,
      encodeCreateIndexPayload({ collectionId, field: "email", type: "string", unique: true })
    );
    storage.close();

    assert.throws(() => pocketDb({ path }), /share the same value/);
    assert.equal(existsSync(`${path}.lock`), false, "a failed open must release the lock");
    // Same error again: not a leftover lock or descriptor problem.
    assert.throws(() => pocketDb({ path }), /share the same value/);
  });
});

describe("replay does not decode documents", () => {
  /** Writes a `put1` whose document body is not valid JSON (valid CRC). */
  function appendUndecodableDocument(path: string, collectionId: Buffer): void {
    const brokenEncoder: DocumentEncoder = {
      encode: () => Buffer.from("{not json", "utf8"),
      decode: () => {
        throw new Error("unused");
      }
    } as unknown as DocumentEncoder;
    const documentId = createObjectId();
    const storage = FileStorage.open(path);
    storage.appendOperation(
      PUT_DOCUMENT_OPERATION,
      encodePutDocumentPayload({ collectionId, documentId, document: {} }, brokenEncoder)
    );
    storage.close();
  }

  it("opens when an unindexed collection holds an undecodable document; reading it fails", () => {
    const path = createTempPath();
    const db = pocketDb({ path });
    const logs = db.collection("logs");
    logs.insertOne({ message: "ok" });
    const collectionId = Buffer.from((logs as any).id);
    db.close();

    appendUndecodableDocument(path, collectionId);

    const reopened = pocketDb({ path });
    assert.equal(reopened.collection("logs").countDocuments(), 2);
    assert.throws(() => reopened.collection("logs").find({ message: "ok" }).toArray());
    reopened.close();
  });

  it("fails open() when the undecodable document belongs to an indexed collection", () => {
    const path = createTempPath();
    const db = pocketDb({ path });
    const users = db.collection("users");
    users.createIndex("name", { type: "string" });
    users.insertOne({ name: "Ada" });
    const collectionId = Buffer.from((users as any).id);
    db.close();

    appendUndecodableDocument(path, collectionId);

    assert.throws(() => pocketDb({ path }));
    assert.equal(existsSync(`${path}.lock`), false);
  });
});
