import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as zlib from "node:zlib";
import { crc32, crc32Js } from "../src/storage/crc32.js";

/**
 * `crc32` uses `zlib.crc32` when available (Node >= 20.15 / 22.2) and falls
 * back to the JS table loop. Both must produce the checksum stored in existing
 * files, or databases written by one runtime would fail to open on another.
 */
describe("crc32", () => {
  it("matches the standard CRC-32 check value", () => {
    // CRC-32/ISO-HDLC check value for the ASCII string "123456789".
    assert.equal(crc32(Buffer.from("123456789", "ascii")), 0xcbf43926);
    assert.equal(crc32Js(Buffer.from("123456789", "ascii")), 0xcbf43926);
  });

  it("returns the same value as the JS fallback for varied inputs", () => {
    const inputs = [
      Buffer.alloc(0),
      Buffer.from([0]),
      Buffer.from([0xff, 0xff, 0xff, 0xff]),
      Buffer.from("put1 payload with some text", "utf8"),
      Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 131 + 17) & 0xff))
    ];

    for (const input of inputs) {
      assert.equal(crc32(input), crc32Js(input));
    }
  });

  it("returns an unsigned 32-bit integer", () => {
    const value = crc32(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
    assert.ok(Number.isInteger(value) && value >= 0 && value <= 0xffffffff);
  });

  it("uses the native implementation when the runtime has one", { skip: typeof (zlib as any).crc32 !== "function" }, () => {
    assert.notEqual(crc32, crc32Js);
  });
});
