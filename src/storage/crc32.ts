import * as zlib from "node:zlib";

const CRC32_TABLE = createCrc32Table();

/**
 * Native CRC-32 (IEEE 802.3, same polynomial and result as {@link crc32Js}),
 * available from Node 20.15 / 22.2. About 40x faster than the JS loop: on a
 * 1.1GB file the CRC check of every record during replay drops from ~8s to
 * ~0.2s. `undefined` on older Node versions (the package supports Node >= 18).
 */
const nativeCrc32 = (zlib as unknown as { crc32?: (data: Uint8Array) => number }).crc32;

/**
 * CRC-32 of `bytes`, as stored after every operation record.
 * Uses `zlib.crc32` when the runtime provides it, the JS table loop otherwise.
 */
export const crc32: (bytes: Buffer) => number =
  typeof nativeCrc32 === "function" ? (bytes) => nativeCrc32(bytes) >>> 0 : crc32Js;

/**
 * Table-driven JS implementation of CRC-32. Fallback for runtimes without
 * `zlib.crc32`; exported for tests (equivalence with the native version).
 */
export function crc32Js(bytes: Buffer): number {
  let crc = 0xffffffff;

  for (let index = 0; index < bytes.length; index += 1) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ bytes[index]) & 0xff];
  }

  return (crc ^ 0xffffffff) >>> 0;
}

function createCrc32Table(): Uint32Array {
  const table = new Uint32Array(256);

  for (let index = 0; index < table.length; index += 1) {
    let value = index;

    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }

    table[index] = value >>> 0;
  }

  return table;
}
