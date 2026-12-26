import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  FILE_HEADER_BYTES,
  FORMAT_MAJOR_VERSION,
  FORMAT_MAJOR_VERSION_EXTENDED,
  HOLE_OPERATION,
  MAGIC_HEADER,
  MAGIC_HEADER_BYTES,
  SERIALIZATION_FORMAT
} from "../src/storage/constants.js";
import { FileStorage } from "../src/storage/file-storage.js";
import { crc32 } from "../src/storage/crc32.js";
import {
  encodeFileHeader,
  FIRST_EXTENSION_OFFSET,
  headerAuthenticatedData,
  isCriticalExtension
} from "../src/storage/file-header.js";
import {
  ENCRYPTION_EXTENSION_ID,
  KEY_CHECK_EXCLUDED_BYTES,
  KEY_CHECK_NONCE_OFFSET,
  RecordCipher
} from "../src/storage/encryption.js";
import { pocketDb } from "../src/index.js";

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

describe("file header", () => {
  it("writes the full 12-byte header on a new file", () => {
    const path = join(createTempDirectory(), "test.pdb");
    const storage = FileStorage.open(path);
    storage.close();

    // First operation starts exactly after the header.
    const identifier = Buffer.from("wrt1", "utf8");
    const reopen = FileStorage.open(path);
    const offset = reopen.appendOperation(identifier, Buffer.alloc(0));
    reopen.close();

    assert.equal(offset, FILE_HEADER_BYTES);
  });

  it("reopens a valid file without error", () => {
    const path = join(createTempDirectory(), "test.pdb");
    FileStorage.open(path).close();
    assert.doesNotThrow(() => FileStorage.open(path).close());
  });

  it("rejects a file whose magic header does not match", () => {
    const path = join(createTempDirectory(), "bad-magic.pdb");

    // Write a 12-byte header with wrong magic.
    const fd = openSync(path, "wx+");
    const header = Buffer.alloc(FILE_HEADER_BYTES);
    Buffer.from("wrongmag", "utf8").copy(header, 0);
    writeSync(fd, header, 0, header.length, 0);
    closeSync(fd);

    assert.throws(
      () => FileStorage.open(path),
      new RegExp(`expected "${MAGIC_HEADER}" header`)
    );
  });

  it("rejects a file whose format major version differs", () => {
    const path = join(createTempDirectory(), "test.pdb");
    FileStorage.open(path).close();

    // Corrupt the format major version byte (offset 8). Major 1 is the
    // extended header (ADR 0025), so the first unknown major is 2.
    const fd = openSync(path, "r+");
    const bump = Buffer.from([FORMAT_MAJOR_VERSION_EXTENDED + 1]);
    writeSync(fd, bump, 0, 1, MAGIC_HEADER_BYTES.byteLength);
    closeSync(fd);

    assert.throws(
      () => FileStorage.open(path),
      /Unsupported Pocket DB format version/
    );
  });

  it("rejects a file whose serialization format char differs", () => {
    const path = join(createTempDirectory(), "test.pdb");
    FileStorage.open(path).close();

    // Corrupt the serialization format byte (offset 10 = magic(8) + formatMinor(1) + skip(1)).
    const fd = openSync(path, "r+");
    const bump = Buffer.from([SERIALIZATION_FORMAT + 1]);
    writeSync(fd, bump, 0, 1, MAGIC_HEADER_BYTES.byteLength + 2);
    closeSync(fd);

    assert.throws(
      () => FileStorage.open(path),
      /Unsupported serialization format/
    );
  });

  it("rejects a file whose serialization version differs", () => {
    const path = join(createTempDirectory(), "test.pdb");
    FileStorage.open(path).close();

    // Corrupt the serialization version byte (offset 11).
    const fd = openSync(path, "r+");
    const bump = Buffer.from([1]);
    writeSync(fd, bump, 0, 1, MAGIC_HEADER_BYTES.byteLength + 3);
    closeSync(fd);

    assert.throws(
      () => FileStorage.open(path),
      /Unsupported serialization version/
    );
  });

  it("rejects a file that is too short to hold a header", () => {
    const path = join(createTempDirectory(), "short.pdb");

    const fd = openSync(path, "wx+");
    writeSync(fd, Buffer.from("pocket", "utf8"), 0, 6, 0);
    closeSync(fd);

    assert.throws(
      () => FileStorage.open(path),
      /header too short/
    );
  });
});

describe("hol0 (hole operation) replay", () => {
  it("skips hol0 records and makes no change to the database state", () => {
    const path = join(createTempDirectory(), "test.pdb");
    const db = pocketDb({ path });
    const users = db.collection("users");
    users.insertOne({ name: "Ada" });
    db.close();

    // Append a bare hol0 directly via FileStorage.
    const storage = FileStorage.open(path);
    storage.appendOperation(HOLE_OPERATION, Buffer.alloc(0));
    storage.close();

    // Reopen — the hol0 must be silently skipped during replay.
    const reopened = pocketDb({ path });
    const docs = reopened.collection("users").find({}).toArray();
    reopened.close();

    assert.equal(docs.length, 1);
    assert.equal(docs[0].name, "Ada");
  });

  it("allows appending operations after hol0 without corrupting the log", () => {
    const path = join(createTempDirectory(), "test.pdb");
    const db = pocketDb({ path });
    db.collection("users");
    db.close();

    const storage = FileStorage.open(path);
    storage.appendOperation(HOLE_OPERATION, Buffer.alloc(0));
    storage.close();

    // Now open via the full API and insert normally.
    const db2 = pocketDb({ path });
    db2.collection("users").insertOne({ name: "Grace" });
    db2.close();

    const db3 = pocketDb({ path });
    const docs = db3.collection("users").find({}).toArray();
    db3.close();

    assert.equal(docs.length, 1);
    assert.equal(docs[0].name, "Grace");
  });
});

describe("extended file header (version 1)", () => {
  /** Writes a new file made of `header` only. */
  function writeHeaderFile(header: Buffer): string {
    const path = join(createTempDirectory(), "extended.pdb");
    const fd = openSync(path, "wx+");
    writeSync(fd, header, 0, header.length, 0);
    closeSync(fd);
    return path;
  }

  it("keeps the 12-byte version 0 header for a plain file", () => {
    const { bytes } = encodeFileHeader(SERIALIZATION_FORMAT);
    assert.equal(bytes.length, FILE_HEADER_BYTES);
    assert.equal(bytes[MAGIC_HEADER_BYTES.byteLength], FORMAT_MAJOR_VERSION);
  });

  it("classifies extensions by the case of their first letter", () => {
    assert.equal(isCriticalExtension("ENC1"), true);
    assert.equal(isCriticalExtension("Zip1"), true);
    assert.equal(isCriticalExtension("meta"), false);
    assert.equal(isCriticalExtension("nOTE"), false);
    assert.throws(() => encodeFileHeader(SERIALIZATION_FORMAT, [{ identifier: "x!", payload: Buffer.alloc(0) }]), /Invalid header extension identifier/);
  });

  it("skips an unknown ancillary (lowercase) extension and starts records at dataStart", () => {
    const { bytes } = encodeFileHeader(SERIALIZATION_FORMAT, [{ identifier: "meta", payload: Buffer.from("created by a future version") }]);
    const path = writeHeaderFile(bytes);

    const db = pocketDb(path);
    db.collection("c").insertOne({ v: 1 });
    db.close();

    const reopened = pocketDb(path);
    assert.equal(reopened.collection("c").findOne({})?.v, 1);
    assert.equal(reopened.stats().sizeOnDisk, bytes.length + reopened.stats().liveBytes + reopened.stats().deadBytes);
    reopened.close();
  });

  it("refuses an unknown critical (uppercase) extension", () => {
    const { bytes } = encodeFileHeader(SERIALIZATION_FORMAT, [{ identifier: "ZIP9", payload: Buffer.alloc(4) }]);
    const path = writeHeaderFile(bytes);
    assert.throws(() => FileStorage.open(path), /requires header extension "ZIP9"/);
  });

  it("rejects a corrupted extension, an invalid dataStart and a truncated header", () => {
    const { bytes } = encodeFileHeader(SERIALIZATION_FORMAT, [{ identifier: "meta", payload: Buffer.from("abcd") }]);

    const corrupted = Buffer.from(bytes);
    corrupted[FIRST_EXTENSION_OFFSET + 9] ^= 0xff;
    assert.throws(() => FileStorage.open(writeHeaderFile(corrupted)), /header extension CRC32 mismatch/);

    const badStart = Buffer.from(bytes);
    badStart.writeUInt32BE(FILE_HEADER_BYTES, FILE_HEADER_BYTES);
    assert.throws(() => FileStorage.open(writeHeaderFile(badStart)), /invalid data start offset/);

    const pastEnd = Buffer.from(bytes);
    pastEnd.writeUInt32BE(bytes.length + 64, FILE_HEADER_BYTES);
    assert.throws(() => FileStorage.open(writeHeaderFile(pastEnd)), /extended header too short/);

    assert.throws(() => FileStorage.open(writeHeaderFile(bytes.subarray(0, FILE_HEADER_BYTES + 2))), /extended header too short/);
  });

  it("authenticates ancillary extensions of an encrypted file with the key check", () => {
    const key = randomBytes(32);
    const cipher = RecordCipher.create(key);
    const extensions = (payload: Buffer) => [
      { identifier: ENCRYPTION_EXTENSION_ID, payload },
      { identifier: "meta", payload: Buffer.from("owner: genealogy app") }
    ];
    const draft = encodeFileHeader(SERIALIZATION_FORMAT, extensions(cipher.placeholderPayload()));
    const authenticated = headerAuthenticatedData(draft.bytes, draft.payloadOffsets[0] + KEY_CHECK_NONCE_OFFSET, KEY_CHECK_EXCLUDED_BYTES);
    const { bytes, payloadOffsets } = encodeFileHeader(SERIALIZATION_FORMAT, extensions(cipher.extensionPayload(authenticated)));
    const path = writeHeaderFile(bytes);

    const db = pocketDb(path, { encryptionKey: key });
    db.collection("c").insertOne({ v: 42 });
    db.close();
    const reopened = pocketDb(path, { encryptionKey: key });
    assert.equal(reopened.collection("c").findOne({})?.v, 42);
    reopened.close();

    // Edit the ancillary extension and fix its CRC: the key check catches it.
    const raw = readFileSync(path);
    const metaPayload = payloadOffsets[1];
    raw[metaPayload] ^= 0x01;
    const checksumStart = metaPayload + alignTo4(Buffer.byteLength("owner: genealogy app"));
    raw.writeUInt32BE(crc32(raw.subarray(metaPayload - 8, checksumStart)), checksumStart);
    writeFileSync(path, raw);
    assert.throws(() => pocketDb(path, { encryptionKey: key }), /invalid encryption key/);
  });
});

/** Rounds `length` up to a multiple of 4 (header extension payload padding). */
function alignTo4(length: number): number {
  return Math.ceil(length / 4) * 4;
}
