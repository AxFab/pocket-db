import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { pocketDb } from "../src/index.js";
import { PUT_DOCUMENT_OPERATION } from "../src/storage/constants.js";
import { createObjectId } from "../src/storage/document-id.js";
import { encodePutDocumentPayload } from "../src/storage/document-operation.js";
import type { DocumentEncoder } from "../src/storage/encoding/document-encoder.js";
import { jsonEncoder } from "../src/storage/encoding/json-encoder.js";
import { FileStorage } from "../src/storage/file-storage.js";

/**
 * ADR 0024: `db.verify()` reports live documents that cannot be read or
 * decoded; `open({ verify: true })` fails on the first one in a collection
 * without indexes (indexed collections are already decoded by the backfill).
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

/** Encoder writing a body no JSON decoder accepts (the record CRC stays valid). */
const brokenEncoder = {
  encode: () => Buffer.from("{not json", "utf8"),
  decode: () => {
    throw new Error("unused");
  }
} as unknown as DocumentEncoder;

/** Appends a raw `put1` to a closed database file; returns the document id. */
function appendRawDocument(
  path: string,
  collectionId: Buffer,
  encoder: DocumentEncoder,
  document: (id: string) => Record<string, unknown>,
  documentId = createObjectId()
): { id: string; offset: number } {
  const storage = FileStorage.open(path);
  const offset = storage.appendOperation(
    PUT_DOCUMENT_OPERATION,
    encodePutDocumentPayload({ collectionId, documentId, document: document(documentId.toString("hex")) }, encoder)
  );
  storage.close();
  return { id: documentId.toString("hex"), offset };
}

/** A database with a healthy `users` (indexed) and `logs` (unindexed) collection. */
function createDatabase(path: string): { logsId: Buffer; usersId: Buffer } {
  const db = pocketDb({ path });
  const users = db.collection("users");
  users.createIndex("name", { type: "string" });
  users.insertMany([{ name: "Ada" }, { name: "Grace" }]);
  const logs = db.collection("logs");
  logs.insertMany(Array.from({ length: 50 }, (_, i) => ({ message: `m${i}` })));
  const result = { logsId: Buffer.from((logs as any).id), usersId: Buffer.from((users as any).id) };
  db.close();
  return result;
}

describe("db.verify()", () => {
  it("reports a healthy database as ok, with per-collection counts", () => {
    const path = createTempPath();
    createDatabase(path);
    const db = pocketDb({ path });

    const result = db.verify();

    assert.equal(result.ok, true);
    assert.equal(result.documentCount, 52);
    assert.equal(result.errorCount, 0);
    assert.deepEqual(result.errors, []);
    assert.equal(result.truncated, false);
    assert.deepEqual(
      result.collections.sort((a, b) => a.name.localeCompare(b.name)),
      [
        { name: "logs", documentCount: 50, errorCount: 0 },
        { name: "users", documentCount: 2, errorCount: 0 }
      ]
    );
    db.close();
  });

  it("reports an undecodable document without throwing, with its collection, id and offset", () => {
    const path = createTempPath();
    const { logsId } = createDatabase(path);
    const broken = appendRawDocument(path, logsId, brokenEncoder, () => ({}));
    const db = pocketDb({ path });

    const result = db.verify();

    assert.equal(result.ok, false);
    assert.equal(result.errorCount, 1);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].collection, "logs");
    assert.equal(result.errors[0].id, broken.id);
    assert.equal(result.errors[0].offset, broken.offset);
    assert.match(result.errors[0].message, /JSON|Unexpected|token/i);
    db.close();
  });

  it("reports a document whose _id does not match its record", () => {
    const path = createTempPath();
    const { logsId } = createDatabase(path);
    appendRawDocument(path, logsId, jsonEncoder, () => ({ _id: "0".repeat(24), message: "mismatch" }));
    const db = pocketDb({ path });

    const result = db.verify();

    assert.equal(result.errorCount, 1);
    assert.match(result.errors[0].message, /does not match the record id/);
    db.close();
  });

  it("checks only live documents: a bad superseded version is not reported", () => {
    const path = createTempPath();
    const { logsId } = createDatabase(path);
    const broken = appendRawDocument(path, logsId, brokenEncoder, () => ({}));
    // A later valid version of the same document makes the broken one dead.
    appendRawDocument(path, logsId, jsonEncoder, (id) => ({ _id: id, message: "fixed" }), Buffer.from(broken.id, "hex"));
    const db = pocketDb({ path });

    assert.equal(db.verify().ok, true);
    assert.equal(db.collection("logs").findOne({ message: "fixed" })?._id, broken.id);
    db.close();
  });

  it("limits the listed errors to maxErrors and counts them all", () => {
    const path = createTempPath();
    const { logsId } = createDatabase(path);
    for (let i = 0; i < 5; i += 1) appendRawDocument(path, logsId, brokenEncoder, () => ({}));
    const db = pocketDb({ path });

    const result = db.verify({ maxErrors: 2 });

    assert.equal(result.errorCount, 5);
    assert.equal(result.errors.length, 2);
    assert.equal(result.truncated, true);
    assert.equal(db.verify({ maxErrors: 0 }).errors.length, 0);
    db.close();
  });

  it("restricts the check to the requested collections and rejects unknown names", () => {
    const path = createTempPath();
    const { logsId } = createDatabase(path);
    appendRawDocument(path, logsId, brokenEncoder, () => ({}));
    const db = pocketDb({ path });

    const usersOnly = db.verify({ collections: ["users"] });
    assert.equal(usersOnly.ok, true);
    assert.deepEqual(usersOnly.collections.map((collection) => collection.name), ["users"]);

    assert.throws(() => db.verify({ collections: ["missing"] }), /unknown collection "missing"/);
    assert.throws(() => db.verify({ maxErrors: -1 }), /maxErrors/);
    assert.throws(() => db.verify({ maxErrors: 1.5 }), /maxErrors/);
    db.close();
  });

  it("reads through bounded windows", () => {
    const path = createTempPath();
    const db = pocketDb({ path, maxReadBytes: 4096 });
    db.collection("logs").insertMany(Array.from({ length: 2000 }, (_, i) => ({ message: `message-${i}` })));

    const storage = (db.collection("logs") as any).storage;
    const lengths: number[] = [];
    const original = storage.readRawBytesInto.bind(storage);
    storage.readRawBytesInto = (target: Buffer, offset: number, length: number) => {
      lengths.push(length);
      return original(target, offset, length);
    };

    assert.equal(db.verify().documentCount, 2000);
    assert.ok(lengths.length > 1);
    assert.ok(Math.max(...lengths) <= 4096 + 4096, `largest read ${Math.max(...lengths)} bytes`);
    db.close();
  });
});

describe("open({ verify: true })", () => {
  it("opens a healthy database", () => {
    const path = createTempPath();
    createDatabase(path);
    const db = pocketDb({ path, verify: true });
    assert.equal(db.collection("logs").countDocuments(), 50);
    db.close();
  });

  it("fails on an undecodable document of an unindexed collection, and releases the file", () => {
    const path = createTempPath();
    const { logsId } = createDatabase(path);
    const broken = appendRawDocument(path, logsId, brokenEncoder, () => ({}));

    assert.throws(
      () => pocketDb({ path, verify: true }),
      (error: Error) => error.message.includes(`document "${broken.id}"`) && error.message.includes('collection "logs"')
    );
    assert.equal(existsSync(`${path}.lock`), false, "a failed open must release the lock");

    // Without the option the database still opens (ADR 0021): the document
    // only fails when read.
    const db = pocketDb({ path });
    assert.equal(db.verify().errorCount, 1);
    db.close();
  });
});
