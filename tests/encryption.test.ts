import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { pocketDb } from "../src/index.js";
import {
  FILE_HEADER_BYTES,
  MAGIC_HEADER_BYTES,
  OPERATION_CRC32_BYTES,
  OPERATION_HEADER_BYTES,
  OPERATION_IDENTIFIER_BYTES,
  PUT_DOCUMENT_OPERATION,
  TRANSACTION_BEGIN_OPERATION
} from "../src/storage/constants.js";
import { crc32 } from "../src/storage/crc32.js";
import {
  assertEncryptionKey,
  ENCRYPTION_EXTENSION_BYTES,
  ENCRYPTION_EXTENSION_ID,
  ENCRYPTION_OVERHEAD_BYTES,
  RecordCipher
} from "../src/storage/encryption.js";
import { FIRST_EXTENSION_OFFSET } from "../src/storage/file-header.js";
import { FileStorage } from "../src/storage/file-storage.js";

// Tests for at-rest encryption (ADR 0025).

const tempDirectories: string[] = [];

function createTempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "pocket-db-encryption-"));
  tempDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** A fresh raw 32-byte key (HKDF path, no scrypt cost). */
function rawKey(): Buffer {
  return randomBytes(32);
}

/** Size of the header of a new encrypted file: 12 + dataStart (4) + ENC1 record (8 + 52 + 4). */
const ENCRYPTED_HEADER_BYTES = FIRST_EXTENSION_OFFSET + OPERATION_HEADER_BYTES + ENCRYPTION_EXTENSION_BYTES + OPERATION_CRC32_BYTES;

/** Start offsets and lengths of every record of an encrypted database file. */
function recordSpans(file: Buffer): Array<{ offset: number; length: number; identifier: string }> {
  const spans: Array<{ offset: number; length: number; identifier: string }> = [];
  let offset = file.readUInt32BE(FILE_HEADER_BYTES); // dataStart of the version 1 header

  while (offset < file.length) {
    const payloadLength = file.readUInt32BE(offset + OPERATION_IDENTIFIER_BYTES);
    const length = OPERATION_HEADER_BYTES + payloadLength + OPERATION_CRC32_BYTES;
    spans.push({ offset, length, identifier: file.toString("latin1", offset, offset + 4) });
    offset += length;
  }

  return spans;
}

/** Recomputes the CRC32 of the record at `offset` after its bytes were edited. */
function fixCrc(file: Buffer, offset: number, length: number): void {
  const checksumStart = offset + length - OPERATION_CRC32_BYTES;
  file.writeUInt32BE(crc32(file.subarray(offset, checksumStart)), checksumStart);
}

/** Sorts documents by `_id` so reads can be compared regardless of order. */
function byId<T extends { _id?: unknown }>(documents: T[]): T[] {
  return [...documents].sort((a, b) => String(a._id).localeCompare(String(b._id)));
}

describe("RecordCipher", () => {
  it("seals and opens a payload, adding a constant 28-byte overhead", () => {
    const cipher = RecordCipher.create(rawKey());
    const payload = Buffer.from("hello, encrypted pocket-db");
    const sealed = cipher.seal(PUT_DOCUMENT_OPERATION, payload, 1024);

    assert.equal(sealed.byteLength, payload.byteLength + ENCRYPTION_OVERHEAD_BYTES);
    assert.equal(ENCRYPTION_OVERHEAD_BYTES % 4, 0, "keeps the 4-byte payload alignment");
    assert.equal(sealed.includes(payload), false);
    assert.deepEqual(cipher.open(PUT_DOCUMENT_OPERATION, sealed, 1024), payload);
  });

  it("seals an empty payload (txnb/txnc records)", () => {
    const cipher = RecordCipher.create(rawKey());
    const sealed = cipher.seal(Buffer.from("txnb"), Buffer.alloc(0), 64);

    assert.equal(sealed.byteLength, ENCRYPTION_OVERHEAD_BYTES);
    assert.equal(cipher.open(Buffer.from("txnb"), sealed, 64).byteLength, 0);
  });

  it("uses a fresh nonce for every seal, so equal plaintexts never give equal ciphertexts", () => {
    const cipher = RecordCipher.create(rawKey());
    const payload = Buffer.from("same record name, again and again");
    const nonces = new Set<string>();

    for (let i = 0; i < 3000; i++) {
      const sealed = cipher.seal(PUT_DOCUMENT_OPERATION, payload, 64);
      nonces.add(sealed.toString("hex"));
    }

    assert.equal(nonces.size, 3000);
  });

  it("refuses a payload opened at another offset, under another identifier, or modified", () => {
    const cipher = RecordCipher.create(rawKey());
    const sealed = cipher.seal(PUT_DOCUMENT_OPERATION, Buffer.from("payload"), 4096);
    const flipped = Buffer.from(sealed);
    flipped[14] ^= 0x01;

    assert.throws(() => cipher.open(PUT_DOCUMENT_OPERATION, sealed, 4100), /failed authentication/);
    assert.throws(() => cipher.open(Buffer.from("del1"), sealed, 4096), /failed authentication/);
    assert.throws(() => cipher.open(PUT_DOCUMENT_OPERATION, flipped, 4096), /failed authentication/);
    assert.throws(() => cipher.open(PUT_DOCUMENT_OPERATION, Buffer.alloc(10), 4096), /too short/);
  });

  it("re-derives the same key from the ENC1 payload, and rejects a wrong key, a tampered salt or other header bytes", () => {
    const key = rawKey();
    const authenticated = Buffer.from("header bytes covered by the key check");
    const cipher = RecordCipher.create(key);
    const payload = cipher.extensionPayload(authenticated);
    const reopened = RecordCipher.fromExtension(payload, key, authenticated);

    assert.equal(payload.byteLength, ENCRYPTION_EXTENSION_BYTES);
    assert.equal(reopened.hasSameKey(cipher), true);
    assert.throws(() => RecordCipher.fromExtension(payload, rawKey(), authenticated), /invalid encryption key/);
    assert.throws(() => RecordCipher.fromExtension(payload, key, Buffer.from("other header bytes")), /invalid encryption key/);

    const tampered = Buffer.from(payload);
    tampered[10] ^= 0xff; // inside the salt
    assert.throws(() => RecordCipher.fromExtension(tampered, key, authenticated), /invalid encryption key/);
  });

  it("peeks the first plaintext bytes without a full decryption", () => {
    const cipher = RecordCipher.create(rawKey());
    const payload = Buffer.from("0123456789abcdef-and-a-long-document-body");
    const sealed = cipher.seal(PUT_DOCUMENT_OPERATION, payload, 64);

    assert.deepEqual(cipher.peekPrefix(sealed, 16), payload.subarray(0, 16));
    assert.throws(() => cipher.peekPrefix(sealed, 17), /cannot peek/);
  });

  it("validates key material", () => {
    assert.throws(() => assertEncryptionKey(""), /must not be empty/);
    assert.throws(() => assertEncryptionKey(Buffer.alloc(16)), /exactly 32 bytes/);
    assert.throws(() => assertEncryptionKey(42), /must be a non-empty string/);
    assert.equal(assertEncryptionKey("secret"), "secret");
  });
});

describe("encrypted database — round trip", () => {
  it("stores documents, collections and indexes encrypted and reads them back with the key", () => {
    const path = join(createTempDirectory(), "secret.pdb");
    const key = rawKey();
    const db = pocketDb(path, { encryptionKey: key });
    const people = db.collection("genealogy_people");

    assert.equal(db.encrypted, true);
    people.createIndex("birthYear", { type: "number" });
    people.createIndex("surname", { type: "string" });
    people.insertMany(
      Array.from({ length: 500 }, (_, i) => ({
        surname: i % 2 === 0 ? "Bavarois" : "Lemarchand",
        given: `Person-${i}`,
        birthYear: 1800 + (i % 150)
      }))
    );
    const expected = byId(people.find({ surname: "Lemarchand", birthYear: { $gte: 1900 } }).toArray());
    db.close();

    // Nothing readable on disk: no collection name, field name or value.
    const raw = readFileSync(path);
    for (const needle of ["genealogy_people", "surname", "Lemarchand", "Person-1", "birthYear"]) {
      assert.equal(raw.includes(Buffer.from(needle)), false, `"${needle}" must not appear in clear`);
    }

    const reopened = pocketDb(path, { encryptionKey: key });
    const again = reopened.collection("genealogy_people");
    assert.equal(reopened.encrypted, true);
    assert.equal(again.countDocuments(), 500);
    assert.deepEqual(byId(again.find({ surname: "Lemarchand", birthYear: { $gte: 1900 } }).toArray()), expected);
    assert.deepEqual(
      again.find({}).sort({ birthYear: -1, given: 1 }).limit(3).toArray().map((d) => d.given),
      ["Person-149", "Person-299", "Person-449"]
    );
    assert.equal(reopened.verify().ok, true);
    reopened.close();
  });

  it("writes a version 1 header with a critical ENC1 extension, so older versions refuse the file", () => {
    const path = join(createTempDirectory(), "header.pdb");
    pocketDb(path, { encryptionKey: rawKey() }).close();
    const raw = readFileSync(path);

    assert.equal(raw.length, ENCRYPTED_HEADER_BYTES);
    assert.equal(raw[MAGIC_HEADER_BYTES.byteLength], 1, "format major 1: refused by versions that only know 0");
    assert.equal(raw.readUInt32BE(FILE_HEADER_BYTES), ENCRYPTED_HEADER_BYTES, "dataStart");
    assert.equal(raw.toString("latin1", FIRST_EXTENSION_OFFSET, FIRST_EXTENSION_OFFSET + 4), ENCRYPTION_EXTENSION_ID);
  });

  it("detects tampering with any header byte through the key check", () => {
    const path = join(createTempDirectory(), "header-tamper.pdb");
    const key = rawKey();
    pocketDb(path, { encryptionKey: key }).close();
    const raw = readFileSync(path);

    // Change the serialization format byte ('j' -> 'b'): no CRC covers the
    // 12-byte prefix, but the key check does.
    raw[MAGIC_HEADER_BYTES.byteLength + 2] = "b".charCodeAt(0);
    writeFileSync(path, raw);
    assert.throws(() => pocketDb(path, { encryptionKey: key }), /invalid encryption key/);
  });

  it("works with the BSON serialization", () => {
    const path = join(createTempDirectory(), "bson.pdb");
    const key = rawKey();
    const db = pocketDb(path, { encryptionKey: key, serialization: "bson" });
    db.collection("c").insertOne({ n: 1, s: "bson" });
    db.close();

    const reopened = pocketDb(path, { encryptionKey: key });
    assert.equal(reopened.collection("c").findOne({ n: 1 })?.s, "bson");
    reopened.close();
  });

  it("supports a passphrase (scrypt) and rejects a wrong one", () => {
    const path = join(createTempDirectory(), "pass.pdb");
    const db = pocketDb(path, { encryptionKey: "correct horse battery staple" });
    db.collection("c").insertOne({ v: 1 });
    db.close();

    assert.throws(() => pocketDb(path, { encryptionKey: "wrong horse" }), /invalid encryption key/);
    assert.throws(() => pocketDb(path, { encryptionKey: rawKey() }), /encrypted with a passphrase/);

    const reopened = pocketDb(path, { encryptionKey: "correct horse battery staple" });
    assert.equal(reopened.collection("c").findOne({})?.v, 1);
    reopened.close();
  });

  it("keeps the 80-byte header out of the stats byte counters", () => {
    const path = join(createTempDirectory(), "stats.pdb");
    const db = pocketDb(path, { encryptionKey: rawKey() });
    const c = db.collection("c");
    const { insertedIds } = c.insertMany([{ a: 1 }, { a: 2 }, { a: 3 }]);
    c.updateOne(insertedIds[0], { $set: { a: 10 } });
    const stats = db.stats();

    assert.equal(stats.sizeOnDisk, ENCRYPTED_HEADER_BYTES + stats.liveBytes + stats.deadBytes);
    db.close();
  });
});

describe("encrypted database — key handling at open", () => {
  it("refuses to open an encrypted file without a key or with a wrong key, and releases the lock", () => {
    const path = join(createTempDirectory(), "locked.pdb");
    const key = rawKey();
    pocketDb(path, { encryptionKey: key }).close();

    assert.throws(() => pocketDb(path), /is encrypted: pass the encryptionKey option/);
    assert.throws(() => pocketDb(path, { encryptionKey: rawKey() }), /invalid encryption key/);
    assert.throws(() => pocketDb(path, { encryptionKey: "a passphrase" }), /encrypted with a raw key/);

    // The failed opens released the lock.
    pocketDb(path, { encryptionKey: key }).close();
  });

  it("refuses a key for an existing plain file", () => {
    const path = join(createTempDirectory(), "plain.pdb");
    pocketDb(path).close();

    assert.throws(() => pocketDb(path, { encryptionKey: rawKey() }), /is not encrypted/);
    pocketDb(path).close();
  });

  it("rejects invalid key material before creating a file", () => {
    const path = join(createTempDirectory(), "never.pdb");
    assert.throws(() => pocketDb(path, { encryptionKey: Buffer.alloc(8) }), /exactly 32 bytes/);
    assert.throws(() => readFileSync(path), /ENOENT/);
  });
});

describe("encrypted database — tamper detection", () => {
  it("detects a modified document body on read and in verify() (CRC fixed up)", () => {
    const path = join(createTempDirectory(), "tamper.pdb");
    const key = rawKey();
    const db = pocketDb(path, { encryptionKey: key });
    db.collection("c").insertMany([{ v: 1 }, { v: 2 }, { v: 3 }]);
    db.close();

    const raw = readFileSync(path);
    const target = recordSpans(raw).find((span) => span.identifier === "put1")!;
    raw[target.offset + OPERATION_HEADER_BYTES + 20] ^= 0x01;
    fixCrc(raw, target.offset, target.length);
    writeFileSync(path, raw);

    // Replay only peeks put1 identities (ADR 0025): the body of an unindexed
    // collection is authenticated when it is read.
    const reopened = pocketDb(path, { encryptionKey: key });
    assert.throws(() => reopened.collection("c").find({}).toArray(), /failed authentication/);
    const report = reopened.verify();
    assert.equal(report.ok, false);
    assert.equal(report.errorCount, 1);
    assert.match(report.errors[0].message, /failed authentication/);
    reopened.close();
    // Not mistaken for a torn tail: nothing was truncated.
    assert.equal(readFileSync(path).length, raw.length);
  });

  it("fails open when a modified document belongs to an indexed collection (backfill reads it)", () => {
    const path = join(createTempDirectory(), "tamper-indexed.pdb");
    const key = rawKey();
    const db = pocketDb(path, { encryptionKey: key });
    const c = db.collection("c");
    c.createIndex("v", { type: "number" });
    c.insertMany([{ v: 1 }, { v: 2 }, { v: 3 }]);
    db.close();

    const raw = readFileSync(path);
    const target = recordSpans(raw).find((span) => span.identifier === "put1")!;
    raw[target.offset + OPERATION_HEADER_BYTES + 20] ^= 0x01;
    fixCrc(raw, target.offset, target.length);
    writeFileSync(path, raw);

    assert.throws(() => pocketDb(path, { encryptionKey: key }), /failed authentication/);
  });

  it("fails open when a non-document record (del1, ncl1, ...) was modified: always authenticated at replay", () => {
    const path = join(createTempDirectory(), "tamper-del.pdb");
    const key = rawKey();
    const db = pocketDb(path, { encryptionKey: key });
    const c = db.collection("c");
    const { insertedIds } = c.insertMany([{ v: 1 }, { v: 2 }]);
    c.deleteOne(insertedIds[0]);
    c.insertOne({ v: 3 });
    db.close();

    const raw = readFileSync(path);
    const target = recordSpans(raw).find((span) => span.identifier === "del1")!;
    raw[target.offset + OPERATION_HEADER_BYTES + 20] ^= 0x01;
    fixCrc(raw, target.offset, target.length);
    writeFileSync(path, raw);

    assert.throws(() => pocketDb(path, { encryptionKey: key }), /failed authentication/);
  });

  it("detects two records of the same size swapped (offset bound as AAD)", () => {
    const path = join(createTempDirectory(), "swap.pdb");
    const key = rawKey();
    const db = pocketDb(path, { encryptionKey: key });
    const c = db.collection("c");
    c.insertOne({ v: "aaaa" });
    c.insertOne({ v: "bbbb" });
    db.close();

    const raw = readFileSync(path);
    const puts = recordSpans(raw).filter((span) => span.identifier === "put1");
    assert.equal(puts[0].length, puts[1].length);
    const first = Buffer.from(raw.subarray(puts[0].offset, puts[0].offset + puts[0].length));
    raw.copy(raw, puts[0].offset, puts[1].offset, puts[1].offset + puts[1].length);
    first.copy(raw, puts[1].offset);
    writeFileSync(path, raw);

    const reopened = pocketDb(path, { encryptionKey: key });
    assert.throws(() => reopened.collection("c").findOne({ v: "aaaa" }), /failed authentication/);
    assert.equal(reopened.verify().errorCount, 2);
    reopened.close();
  });

  it("still recovers a torn trailing record without the key being involved", () => {
    const path = join(createTempDirectory(), "torn.pdb");
    const key = rawKey();
    const db = pocketDb(path, { encryptionKey: key });
    db.collection("c").insertOne({ v: 1 });
    db.close();

    // Half a record header: a crash mid-append.
    appendFileSync(path, Buffer.from("put1\x00\x00"));
    const reopened = pocketDb(path, { encryptionKey: key });
    assert.equal(reopened.recovered, true);
    assert.equal(reopened.collection("c").countDocuments(), 1);
    reopened.close();
  });
});

describe("encrypted database — uncommitted batches (ADR 0026)", () => {
  /** An encrypted txnb/txnc record: envelope (12 bytes) + nonce and tag (28 bytes). */
  const ENCRYPTED_MARKER_BYTES = 12 + ENCRYPTION_OVERHEAD_BYTES;
  const batches: Record<string, (db: ReturnType<typeof pocketDb>) => void> = {
    insertMany: (db) => db.collection("items").insertMany([{ n: 7 }, { n: 8 }]),
    updateMany: (db) => db.collection("items").updateMany({}, { $inc: { n: 5 } }),
    deleteMany: (db) => db.collection("items").deleteMany({})
  };

  /** Sorted `n` values of `items`. */
  function values(db: ReturnType<typeof pocketDb>): unknown[] {
    return db.collection("items").find().toArray().map((document) => document.n).sort();
  }

  for (const batch of Object.keys(batches)) {
    for (const cutBytes of [ENCRYPTED_MARKER_BYTES, 5, ENCRYPTED_MARKER_BYTES + 6]) {
      it(`${batch}, ${cutBytes} bytes missing: discards the batch from peeked identities and keeps later writes`, () => {
        mock.method(console, "warn", () => undefined);
        const path = join(createTempDirectory(), "batch.pdb");
        const key = rawKey();
        const db = pocketDb(path, { encryptionKey: key });
        db.collection("items").insertMany([{ n: 1 }, { n: 2 }, { n: 3 }]);
        const sizeBefore = db.stats().sizeOnDisk;
        batches[batch](db);
        db.close();
        truncateSync(path, statSync(path).size - cutBytes);

        const reopened = pocketDb(path, { encryptionKey: key });
        assert.equal(reopened.recovered, true);
        assert.equal(reopened.stats().sizeOnDisk, sizeBefore);
        assert.deepEqual(values(reopened), [1, 2, 3]);
        reopened.collection("items").insertMany([{ n: 4 }, { n: 5 }]);
        reopened.close();

        const again = pocketDb(path, { encryptionKey: key });
        assert.equal(again.recovered, false);
        assert.deepEqual(values(again), [1, 2, 3, 4, 5]);
        assert.equal(again.verify().ok, true);
        again.close();
        mock.restoreAll();
      });
    }
  }

  it("discards a lone sealed txnb", () => {
    mock.method(console, "warn", () => undefined);
    const path = join(createTempDirectory(), "lone.pdb");
    const key = rawKey();
    const db = pocketDb(path, { encryptionKey: key });
    db.collection("items").insertOne({ n: 1 });
    db.close();
    const storage = FileStorage.open(path, "relaxed", undefined, undefined, { key });
    storage.appendOperation(TRANSACTION_BEGIN_OPERATION, Buffer.alloc(0));
    storage.close();

    const reopened = pocketDb(path, { encryptionKey: key });
    assert.equal(reopened.recovered, true);
    reopened.collection("items").insertOne({ n: 2 });
    reopened.close();
    const again = pocketDb(path, { encryptionKey: key });
    assert.deepEqual(values(again), [1, 2]);
    again.close();
    mock.restoreAll();
  });

  it("rolls the file back when an append fails mid-batch", () => {
    const path = join(createTempDirectory(), "rollback.pdb");
    const key = rawKey();
    const db = pocketDb(path, { encryptionKey: key });
    db.collection("items").insertMany([{ n: 1 }]);
    const sizeBefore = db.stats().sizeOnDisk;
    let calls = 0;
    const original = FileStorage.prototype.appendOperation;
    mock.method(FileStorage.prototype, "appendOperation", function (this: FileStorage, id: Buffer, payload: Buffer) {
      calls += 1;
      if (calls === 3) throw new Error("disk full");
      return original.call(this, id, payload);
    });

    assert.throws(() => db.collection("items").insertMany([{ n: 2 }, { n: 3 }, { n: 4 }]), /disk full/);
    mock.restoreAll();
    assert.equal(db.stats().sizeOnDisk, sizeBefore);
    db.collection("items").insertOne({ n: 5 });
    db.close();

    const reopened = pocketDb(path, { encryptionKey: key });
    assert.equal(reopened.recovered, false);
    assert.deepEqual(values(reopened), [1, 5]);
    reopened.close();
  });
});

describe("encrypted database — compaction and clones", () => {
  it("compacts in place, sealing moved records again for their new offsets", () => {
    const path = join(createTempDirectory(), "compact.pdb");
    const key = rawKey();
    const db = pocketDb(path, { encryptionKey: key });
    const c = db.collection("c");
    c.createIndex("n", { type: "number" });
    const { insertedIds } = c.insertMany(Array.from({ length: 200 }, (_, n) => ({ n, label: `doc-${n}` })));
    for (let i = 0; i < 200; i += 2) c.updateOne(insertedIds[i], { $set: { even: true } });
    for (let i = 0; i < 200; i += 5) c.deleteOne(insertedIds[i]);
    const expected = byId(c.find({}).toArray());
    const before = db.stats().sizeOnDisk;

    db.compact();
    assert.ok(db.stats().sizeOnDisk < before);
    assert.deepEqual(byId(c.find({}).toArray()), expected);
    assert.deepEqual(byId(c.find({ n: { $lt: 20 } }).toArray()), expected.filter((d) => (d.n as number) < 20));
    db.close();

    const reopened = pocketDb(path, { encryptionKey: key });
    assert.deepEqual(byId(reopened.collection("c").find({}).toArray()), expected);
    assert.equal(reopened.verify().ok, true);
    reopened.close();
  });

  it("clones with the same key by default", () => {
    const directory = createTempDirectory();
    const key = rawKey();
    const db = pocketDb(join(directory, "src.pdb"), { encryptionKey: key });
    db.collection("c").insertMany([{ v: 1 }, { v: 2 }]);
    db.cloneToFile(join(directory, "copy.pdb"));
    db.close();

    assert.throws(() => pocketDb(join(directory, "copy.pdb")), /is encrypted/);
    const copy = pocketDb(join(directory, "copy.pdb"), { encryptionKey: key });
    assert.equal(copy.collection("c").countDocuments(), 2);
    copy.close();
  });

  it("rotates the key, decrypts and encrypts through cloneToFile", () => {
    const directory = createTempDirectory();
    const oldKey = rawKey();
    const newKey = rawKey();

    // Plain → encrypted.
    const plain = pocketDb(join(directory, "plain.pdb"));
    plain.collection("c").insertMany([{ v: "x" }, { v: "y" }]);
    plain.cloneToFile(join(directory, "enc-old.pdb"), { encryptionKey: oldKey });
    plain.close();

    // Rotation: old key → new key.
    const old = pocketDb(join(directory, "enc-old.pdb"), { encryptionKey: oldKey });
    old.cloneToFile(join(directory, "enc-new.pdb"), { encryptionKey: newKey });
    // Decryption: encrypted → plain.
    old.cloneToFile(join(directory, "decrypted.pdb"), { encryptionKey: null });
    old.close();

    assert.throws(() => pocketDb(join(directory, "enc-new.pdb"), { encryptionKey: oldKey }), /invalid encryption key/);
    const rotated = pocketDb(join(directory, "enc-new.pdb"), { encryptionKey: newKey });
    assert.deepEqual(rotated.collection("c").find({}).sort({ v: 1 }).toArray().map((d) => d.v), ["x", "y"]);
    rotated.close();

    const decrypted = pocketDb(join(directory, "decrypted.pdb"));
    assert.equal(decrypted.encrypted, false);
    assert.equal(decrypted.collection("c").countDocuments(), 2);
    decrypted.close();
    assert.ok(readFileSync(join(directory, "decrypted.pdb")).includes(Buffer.from('"x"')));
  });
});

describe("FileStorage — encryption layer", () => {
  it("hands plaintext payloads to every reader: single record, replay scan and windowed reader", () => {
    const path = join(createTempDirectory(), "storage.pdb");
    const storage = FileStorage.open(path, "relaxed", undefined, undefined, { key: rawKey() });
    const identifier = Buffer.from("wrt1");
    const payloads = Array.from({ length: 50 }, (_, i) => Buffer.from(`payload-${i}`.padEnd(32, ".")));
    const offsets = payloads.map((payload) => storage.appendOperation(identifier, payload));

    assert.equal(offsets[0], storage.dataStart);
    assert.deepEqual(storage.readOperationAtOffset(offsets[7]).payload, payloads[7]);
    assert.deepEqual([...storage.readOperations()].map((op) => op.payload), payloads);

    const reader = storage.createRecordReader(offsets);
    assert.deepEqual(payloads.map((_, i) => reader.read(i).payload), payloads);
    storage.close();
  });

  it("yields only the peeked identity of put1 records with putIdentityOnly", () => {
    const path = join(createTempDirectory(), "identity.pdb");
    const storage = FileStorage.open(path, "relaxed", undefined, undefined, { key: rawKey() });
    const identity = Buffer.from("00000001aabbccddeeff001122334455", "hex");
    const putPayload = Buffer.concat([identity, Buffer.from("document body")]);
    storage.appendOperation(PUT_DOCUMENT_OPERATION, putPayload);
    storage.appendOperation(Buffer.from("wrt1"), Buffer.from("other"));

    const [put, other] = [...storage.readOperations(undefined, { putIdentityOnly: true })];
    assert.equal(put.identityOnly, true);
    assert.deepEqual(put.payload, identity);
    assert.equal(other.identityOnly, undefined);
    assert.deepEqual(other.payload, Buffer.from("other"));
    storage.close();
  });
});
