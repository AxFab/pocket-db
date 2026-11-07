import { closeSync, ftruncateSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { MAX_READ_CHUNK_BYTES, readExact } from "../src/storage/file-storage.js";

/**
 * `readExact` must never pass a `length` of 2GiB or more to a single
 * `readSync` call (Node rejects it with `RangeError [ERR_OUT_OF_RANGE]`), so it
 * splits reads into chunks of at most `MAX_READ_CHUNK_BYTES`.
 *
 * The chunking logic is exercised here with a tiny `maxChunkBytes`. The real
 * >2GiB case needs a 2.5GiB allocation, so it only runs when
 * `POCKET_DB_LARGE_TESTS=1` is set.
 */

const tempDirectories: string[] = [];

function createTempFile(content?: Buffer): { path: string; fd: number } {
  const directory = mkdtempSync(join(tmpdir(), "pocket-db-"));
  tempDirectories.push(directory);
  const path = join(directory, "data.bin");
  const fd = openSync(path, "w+");

  if (content) {
    writeSync(fd, content, 0, content.length, 0);
  }

  return { path, fd };
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function patternBytes(length: number): Buffer {
  const buffer = Buffer.alloc(length);

  for (let i = 0; i < length; i += 1) {
    buffer[i] = (i * 31 + 7) & 0xff;
  }

  return buffer;
}

describe("readExact", () => {
  it("keeps the per-syscall chunk below Node's 2GiB read limit", () => {
    assert.ok(MAX_READ_CHUNK_BYTES > 0);
    assert.ok(MAX_READ_CHUNK_BYTES < 2 ** 31);
  });

  it("reads a range spanning many chunks byte for byte", () => {
    const content = patternBytes(1000);
    const { fd } = createTempFile(content);

    try {
      const result = readExact(fd, 900, 13, 7);
      assert.equal(result.length, 900);
      assert.deepEqual(result, content.subarray(13, 913));
    } finally {
      closeSync(fd);
    }
  });

  it("reads correctly when the length is an exact multiple of the chunk size", () => {
    const content = patternBytes(256);
    const { fd } = createTempFile(content);

    try {
      assert.deepEqual(readExact(fd, 256, 0, 64), content);
    } finally {
      closeSync(fd);
    }
  });

  it("reads in a single call when the chunk is larger than the length", () => {
    const content = patternBytes(64);
    const { fd } = createTempFile(content);

    try {
      assert.deepEqual(readExact(fd, 64, 0), content);
    } finally {
      closeSync(fd);
    }
  });

  it("returns an empty buffer for a zero length", () => {
    const { fd } = createTempFile(patternBytes(8));

    try {
      assert.equal(readExact(fd, 0, 0, 4).length, 0);
    } finally {
      closeSync(fd);
    }
  });

  it("throws when the file ends before the requested range", () => {
    const { fd } = createTempFile(patternBytes(100));

    try {
      assert.throws(() => readExact(fd, 50, 80, 16), /unexpected end of file/);
    } finally {
      closeSync(fd);
    }
  });

  it("rejects a non-positive or non-integer chunk size", () => {
    const { fd } = createTempFile(patternBytes(8));

    try {
      assert.throws(() => readExact(fd, 8, 0, 0), /maxChunkBytes/);
      assert.throws(() => readExact(fd, 8, 0, -1), /maxChunkBytes/);
      assert.throws(() => readExact(fd, 8, 0, 1.5), /maxChunkBytes/);
    } finally {
      closeSync(fd);
    }
  });

  it(
    "reads a range larger than 2GiB without RangeError (sparse file)",
    { skip: process.env.POCKET_DB_LARGE_TESTS !== "1" && "set POCKET_DB_LARGE_TESTS=1 to run (allocates 2.5GiB)" },
    () => {
      const size = 2.5 * 1024 * 1024 * 1024;
      const head = Buffer.from("HEAD-MARKER");
      const tail = Buffer.from("TAIL-MARKER");
      const { fd } = createTempFile();

      try {
        ftruncateSync(fd, size);
        writeSync(fd, head, 0, head.length, 0);
        writeSync(fd, tail, 0, tail.length, size - tail.length);

        const result = readExact(fd, size, 0);

        assert.equal(result.length, size);
        assert.deepEqual(result.subarray(0, head.length), head);
        assert.deepEqual(result.subarray(size - tail.length), tail);
        // A byte in the sparse middle reads back as zero.
        assert.equal(result[Math.floor(size / 2)], 0);
      } finally {
        closeSync(fd);
      }
    }
  );
});
