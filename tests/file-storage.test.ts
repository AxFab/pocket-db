import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { FILE_HEADER_BYTES } from "../src/storage/constants.js";
import { FileStorage } from "../src/storage/file-storage.js";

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

describe("FileStorage", () => {
  it("appends and reads an operation at its offset", () => {
    const path = join(createTempDirectory(), "test.pdb");
    const storage = FileStorage.open(path);
    const identifier = Buffer.from("wrt1", "utf8");
    const payload = Buffer.from(JSON.stringify({ collection: "users", id: "1" }), "utf8");

    const offset = storage.appendOperation(identifier, payload);
    const operation = storage.readOperationAtOffset(offset);

    storage.close();

    assert.equal(offset, FILE_HEADER_BYTES);
    assert.deepEqual(operation.identifier, identifier);
    assert.deepEqual(operation.payload, payload);
  });

  it("can read multiple appended operations by offset", () => {
    const path = join(createTempDirectory(), "test.pdb");
    const storage = FileStorage.open(path);
    const firstIdentifier = Buffer.from("ins1", "utf8");
    const secondIdentifier = Buffer.from("del1", "utf8");

    const firstOffset = storage.appendOperation(firstIdentifier, Buffer.from("first", "utf8"));
    const secondOffset = storage.appendOperation(secondIdentifier, Buffer.from("second", "utf8"));

    const first = storage.readOperationAtOffset(firstOffset);
    const second = storage.readOperationAtOffset(secondOffset);

    storage.close();

    assert.deepEqual(first.identifier, firstIdentifier);
    assert.equal(first.payload.toString("utf8"), "first");
    assert.deepEqual(second.identifier, secondIdentifier);
    assert.equal(second.payload.toString("utf8"), "second");
  });

  it("rejects an operation when the CRC32 checksum does not match", () => {
    const path = join(createTempDirectory(), "test.pdb");
    const storage = FileStorage.open(path);
    const offset = storage.appendOperation(Buffer.from("ins1", "utf8"), Buffer.from("valid", "utf8"));

    storage.close();

    const fd = openSync(path, "r+");
    writeSync(fd, Buffer.from("x", "utf8"), 0, 1, offset + 8);
    closeSync(fd);

    const reopened = FileStorage.open(path);

    assert.throws(
      () => reopened.readOperationAtOffset(offset),
      /CRC32 checksum mismatch/
    );

    reopened.close();
  });

  it("reads a record's payload and CRC in a single read after the header", () => {
    // ADR 0015: header (8 bytes), then payload + CRC32 together.
    const path = join(createTempDirectory(), "test.pdb");
    const storage = FileStorage.open(path);
    const payload = Buffer.alloc(1000, 7);
    const offset = storage.appendOperation(Buffer.from("ins1", "utf8"), payload);
    const emptyOffset = storage.appendOperation(Buffer.from("del1", "utf8"), Buffer.alloc(0));

    const operation = storage.readOperationAtOffset(offset);
    const empty = storage.readOperationAtOffset(emptyOffset);
    storage.close();

    assert.deepEqual(operation.payload, payload);
    assert.equal(operation.byteLength, 8 + payload.byteLength + 4);
    assert.equal(empty.payload.byteLength, 0);
    assert.equal(empty.byteLength, 12);

    // The returned buffers are independent copies (callers may keep them).
    operation.payload[0] = 0;
    assert.equal(payload[0], 7);
  });

  it("rejects a record whose payload or CRC is cut off by the end of the file", () => {
    const path = join(createTempDirectory(), "test.pdb");
    const storage = FileStorage.open(path);
    const offset = storage.appendOperation(Buffer.from("ins1", "utf8"), Buffer.from("payload", "utf8"));
    storage.truncateTo(storage.size - 2);

    assert.throws(() => storage.readOperationAtOffset(offset), /unexpected end of file/);
    storage.close();
  });

  describe("readOperations (streaming replay)", () => {
    it("returns nothing for an empty log", () => {
      const path = join(createTempDirectory(), "test.pdb");
      const storage = FileStorage.open(path);

      const operations = [...storage.readOperations()];

      storage.close();
      assert.deepEqual(operations, []);
    });

    it("yields every record in order with the default chunk size", () => {
      const path = join(createTempDirectory(), "test.pdb");
      const storage = FileStorage.open(path);
      const identifier = Buffer.from("ins1", "utf8");
      const offsets: number[] = [];

      for (let i = 0; i < 50; i++) {
        offsets.push(storage.appendOperation(identifier, Buffer.from(`payload-${i}`, "utf8")));
      }

      const operations = [...storage.readOperations()];

      storage.close();
      assert.equal(operations.length, 50);
      operations.forEach((operation, i) => {
        assert.equal(operation.offset, offsets[i]);
        assert.equal(operation.payload.toString("utf8"), `payload-${i}`);
      });
    });

    it("yields identical records regardless of chunk size, including chunks far smaller than a single record", () => {
      const path = join(createTempDirectory(), "test.pdb");
      const storage = FileStorage.open(path);
      const identifier = Buffer.from("ins1", "utf8");

      for (let i = 0; i < 40; i++) {
        // Payload length varies so records straddle chunk boundaries differently
        // from one iteration to the next.
        storage.appendOperation(identifier, Buffer.from(`x${"y".repeat(i % 13)}-${i}`, "utf8"));
      }

      const fullChunk = [...storage.readOperations()];
      // Smaller than a single 8-byte record header: forces the sliding window
      // to refill on almost every record.
      const tinyChunk = [...storage.readOperations(4)];
      // Exactly one byte: the most aggressive boundary-crossing case.
      const oneByteChunk = [...storage.readOperations(1)];

      storage.close();

      assert.equal(tinyChunk.length, fullChunk.length);
      assert.equal(oneByteChunk.length, fullChunk.length);

      for (let i = 0; i < fullChunk.length; i++) {
        assert.equal(tinyChunk[i].offset, fullChunk[i].offset);
        assert.deepEqual(tinyChunk[i].payload, fullChunk[i].payload);
        assert.equal(oneByteChunk[i].offset, fullChunk[i].offset);
        assert.deepEqual(oneByteChunk[i].payload, fullChunk[i].payload);
      }
    });

    it("handles a single record larger than the chunk size", () => {
      const path = join(createTempDirectory(), "test.pdb");
      const storage = FileStorage.open(path);
      const identifier = Buffer.from("ins1", "utf8");
      const largePayload = Buffer.alloc(4096, "z");

      storage.appendOperation(identifier, Buffer.from("before", "utf8"));
      const largeOffset = storage.appendOperation(identifier, largePayload);
      storage.appendOperation(identifier, Buffer.from("after", "utf8"));

      // Chunk size (64 bytes) is far smaller than the 4096-byte payload: the
      // sliding window must grow past chunkBytes for that one record, then
      // shrink back for the next.
      const operations = [...storage.readOperations(64)];

      storage.close();
      assert.equal(operations.length, 3);
      assert.equal(operations[0].payload.toString("utf8"), "before");
      assert.equal(operations[1].offset, largeOffset);
      assert.deepEqual(operations[1].payload, largePayload);
      assert.equal(operations[2].payload.toString("utf8"), "after");
    });
  });

  describe("createRecordReader", () => {
    function appendRecords(storage: FileStorage, payloads: Buffer[]): number[] {
      const identifier = Buffer.from("ins1", "utf8");
      return payloads.map((payload) => storage.appendOperation(identifier, payload));
    }

    function spyOnRawReads(storage: FileStorage): { offset: number; length: number }[] {
      const calls: { offset: number; length: number }[] = [];
      const original = storage.readRawBytesInto.bind(storage);
      (storage as any).readRawBytesInto = (target: Buffer, offset: number, length: number) => {
        calls.push({ offset, length });
        return original(target, offset, length);
      };
      return calls;
    }

    it("reads nearby records together in a window and returns each payload", () => {
      const path = join(createTempDirectory(), "test.pdb");
      const storage = FileStorage.open(path);
      const payloads = Array.from({ length: 50 }, (_, i) => Buffer.from(`record-${i}`, "utf8"));
      const offsets = appendRecords(storage, payloads);
      const rawReads = spyOnRawReads(storage);

      const reader = storage.createRecordReader(offsets);
      const read = offsets.map((_, index) => reader.read(index));

      storage.close();

      assert.equal(reader.length, 50);
      assert.equal(rawReads.length, 1, "50 small adjacent records fit in the first window");
      read.forEach((operation, index) => {
        assert.deepEqual(operation.payload, payloads[index]);
        assert.equal(operation.offset, offsets[index]);
      });
    });

    it("reads records separated by more than the gap threshold on their own", () => {
      const path = join(createTempDirectory(), "test.pdb");
      const storage = FileStorage.open(path);
      const [first] = appendRecords(storage, [Buffer.from("first")]);
      appendRecords(storage, [Buffer.alloc(100 * 1024)]);
      const [second] = appendRecords(storage, [Buffer.from("second")]);
      const rawReads = spyOnRawReads(storage);

      const reader = storage.createRecordReader([first, second]);
      assert.equal(reader.read(0).payload.toString(), "first");
      assert.equal(reader.read(1).payload.toString(), "second");

      storage.close();
      assert.equal(rawReads.length, 0, "no window read for isolated records");
    });

    it("reads a record that ends past the estimated window end on its own", () => {
      const path = join(createTempDirectory(), "test.pdb");
      const storage = FileStorage.open(path);
      const payloads = [Buffer.from("a"), Buffer.from("b"), Buffer.alloc(20 * 1024, 7)];
      const offsets = appendRecords(storage, payloads);

      const reader = storage.createRecordReader(offsets);
      const read = offsets.map((_, index) => reader.read(index));

      storage.close();
      read.forEach((operation, index) => assert.deepEqual(operation.payload, payloads[index]));
    });

    it("reads a record larger than maxReadBytes whole", () => {
      const path = join(createTempDirectory(), "test.pdb");
      const storage = FileStorage.open(path, "relaxed", undefined, 1024);
      const payloads = [Buffer.from("small"), Buffer.alloc(10 * 1024, 3), Buffer.from("tail")];
      const offsets = appendRecords(storage, payloads);

      const reader = storage.createRecordReader(offsets);
      const read = offsets.map((_, index) => reader.read(index));

      storage.close();
      read.forEach((operation, index) => assert.deepEqual(operation.payload, payloads[index]));
    });

    it("tolerates out-of-order access", () => {
      const path = join(createTempDirectory(), "test.pdb");
      const storage = FileStorage.open(path);
      const payloads = Array.from({ length: 20 }, (_, i) => Buffer.from(`r${i}`));
      const offsets = appendRecords(storage, payloads);

      const reader = storage.createRecordReader(offsets);

      for (const index of [19, 0, 10, 5, 18, 1]) {
        assert.deepEqual(reader.read(index).payload, payloads[index]);
      }

      assert.throws(() => reader.read(20), RangeError);
      storage.close();
    });

    it("rejects an invalid maxReadBytes at open", () => {
      const path = join(createTempDirectory(), "test.pdb");
      assert.throws(() => FileStorage.open(path, "relaxed", undefined, 0), /maxReadBytes/);
    });

    it("uses maxReadBytes as the default replay window", () => {
      const path = join(createTempDirectory(), "test.pdb");
      const storage = FileStorage.open(path, "relaxed", undefined, 16);
      appendRecords(storage, Array.from({ length: 10 }, (_, i) => Buffer.from(`replay-${i}`)));
      storage.close();

      const reopened = FileStorage.open(path, "relaxed", undefined, 16);
      const operations = [...reopened.readOperations()];
      reopened.close();

      assert.equal(operations.length, 10);
      assert.equal(operations[9].payload.toString(), "replay-9");
    });
  });
});
