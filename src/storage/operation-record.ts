import {
  OPERATION_CRC32_BYTES,
  OPERATION_HEADER_BYTES,
  OPERATION_IDENTIFIER_BYTES
} from "./constants.js";
import { crc32 } from "./crc32.js";

export interface OperationRecord {
  identifier: Buffer;
  payload: Buffer;
  byteLength?: number;
  offset?: number;
}

export function encodeOperationRecord(operation: OperationRecord): Buffer {
  assertOperationIdentifier(operation.identifier);

  const payloadLength = operation.payload.byteLength;
  const checksumStart = OPERATION_HEADER_BYTES + payloadLength;
  // One buffer for the whole record, CRC computed over a view of it: the
  // payload is copied once (it used to be copied twice, through a temporary
  // `bytesBeforeChecksum` buffer). Every byte is written below.
  const record = Buffer.allocUnsafe(checksumStart + OPERATION_CRC32_BYTES);

  operation.identifier.copy(record, 0);
  record.writeUInt32BE(payloadLength, OPERATION_IDENTIFIER_BYTES);
  operation.payload.copy(record, OPERATION_HEADER_BYTES);
  record.writeUInt32BE(crc32(record.subarray(0, checksumStart)), checksumStart);

  return record;
}

/**
 * Validates the CRC32 of a record and returns its identifier and payload as
 * independent copies, which stay valid whatever happens to the source bytes.
 *
 * @throws Error on a CRC32 mismatch.
 */
export function decodeOperationRecord(bytesBeforeChecksum: Buffer, checksum: Buffer): OperationRecord {
  const view = decodeOperationRecordView(bytesBeforeChecksum, checksum);

  return {
    identifier: Buffer.from(view.identifier),
    payload: Buffer.from(view.payload)
  };
}

/**
 * Same as {@link decodeOperationRecord}, but returns **views** (`subarray`)
 * of `bytesBeforeChecksum` instead of copies. Only for callers that own the
 * source bytes for as long as they use the result, or that consume the
 * payload immediately into a new buffer (decryption): it saves one copy of
 * every payload read.
 *
 * @throws Error on a CRC32 mismatch.
 */
export function decodeOperationRecordView(bytesBeforeChecksum: Buffer, checksum: Buffer): OperationRecord {
  const expectedChecksum = checksum.readUInt32BE(0);
  const actualChecksum = crc32(bytesBeforeChecksum);

  if (actualChecksum !== expectedChecksum) {
    throw new Error("Invalid operation record: CRC32 checksum mismatch.");
  }

  const payloadLength = bytesBeforeChecksum.readUInt32BE(OPERATION_IDENTIFIER_BYTES);
  const payloadStart = OPERATION_HEADER_BYTES;
  const payloadEnd = payloadStart + payloadLength;

  return {
    identifier: bytesBeforeChecksum.subarray(0, OPERATION_IDENTIFIER_BYTES),
    payload: bytesBeforeChecksum.subarray(payloadStart, payloadEnd)
  };
}

export function assertOperationIdentifier(identifier: Buffer): void {
  if (identifier.byteLength !== OPERATION_IDENTIFIER_BYTES) {
    throw new Error(`Operation identifier must be exactly ${OPERATION_IDENTIFIER_BYTES} bytes.`);
  }
}

/**
 * Parse a single operation record from an already-loaded in-memory buffer.
 *
 * `buffer` is the bulk content of the file starting at `FILE_HEADER_BYTES`.
 * `relativeOffset` is `absoluteFileOffset - FILE_HEADER_BYTES`.
 *
 * Uses `subarray` throughout to avoid copying bytes; the returned `identifier`
 * and `payload` are independent copies (via `Buffer.from`) so they remain
 * valid after the bulk buffer is discarded.
 */
export function readOperationFromBuffer(
  buffer: Buffer,
  relativeOffset: number
): OperationRecord & { byteLength: number } {
  const view = readOperationViewFromBuffer(buffer, relativeOffset);
  return { identifier: Buffer.from(view.identifier), payload: Buffer.from(view.payload), byteLength: view.byteLength };
}

/**
 * Same as {@link readOperationFromBuffer}, but `identifier` and `payload` are
 * **views** of `buffer` (see {@link decodeOperationRecordView}): valid only
 * while `buffer` is neither reused nor overwritten. Used on encrypted files,
 * where the payload is decrypted into a new buffer right away, so copying the
 * sealed bytes first would be wasted work.
 */
export function readOperationViewFromBuffer(
  buffer: Buffer,
  relativeOffset: number
): OperationRecord & { byteLength: number } {
  if (relativeOffset + OPERATION_HEADER_BYTES > buffer.length) {
    throw new Error("Invalid operation record: unexpected end of buffer.");
  }

  const payloadLength = buffer.readUInt32BE(relativeOffset + OPERATION_IDENTIFIER_BYTES);
  const totalLength = OPERATION_HEADER_BYTES + payloadLength + OPERATION_CRC32_BYTES;

  if (relativeOffset + totalLength > buffer.length) {
    throw new Error("Invalid operation record: unexpected end of buffer.");
  }

  const bytesBeforeChecksum = buffer.subarray(
    relativeOffset,
    relativeOffset + OPERATION_HEADER_BYTES + payloadLength
  );
  const checksum = buffer.subarray(
    relativeOffset + OPERATION_HEADER_BYTES + payloadLength,
    relativeOffset + totalLength
  );

  const operation = decodeOperationRecordView(bytesBeforeChecksum, checksum);

  return { ...operation, byteLength: totalLength };
}
