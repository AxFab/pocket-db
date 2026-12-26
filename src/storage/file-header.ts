import { readSync } from "node:fs";
import {
  FILE_HEADER_BYTES,
  FORMAT_MAJOR_VERSION,
  FORMAT_MAJOR_VERSION_EXTENDED,
  FORMAT_MINOR_VERSION,
  FORMAT_MINOR_VERSION_EXTENDED,
  MAGIC_HEADER,
  MAGIC_HEADER_BYTES,
  OPERATION_CRC32_BYTES,
  OPERATION_HEADER_BYTES,
  OPERATION_IDENTIFIER_BYTES,
  SERIALIZATION_VERSION
} from "./constants.js";
import { crc32 } from "./crc32.js";
import { alignTo4Bytes } from "./padding.js";

/**
 * File header layouts (see `docs/file-format.md` and ADR 0025).
 *
 * **Version 0** (`major = 0`) — every plain file, unchanged since V1:
 *
 * ```text
 * 8 bytes  magic "pocketdb"
 * 1 byte   format major (0)   1 byte  format minor
 * 1 byte   serialization format   1 byte  serialization version
 * ```
 *
 * Records start at byte 12.
 *
 * **Version 1** (`major = 1`) — written only when the file needs at least one
 * header extension (today: encryption, `ENC1`):
 *
 * ```text
 * 12 bytes  same fields as version 0, major = 1
 * 4 bytes   dataStart, uint32 big-endian: offset of the first record
 * N bytes   header extensions, back to back, up to dataStart
 * ```
 *
 * Each header extension uses the record envelope of the log:
 * `[4-byte identifier][4-byte payload length][payload, 4-byte aligned][CRC32]`.
 * The **case of the first identifier character** says what a reader that
 * does not know the extension must do:
 *
 * - uppercase (`A`–`Z`) — **critical**: the file cannot be read correctly
 *   without understanding it; an unknown critical extension fails `open()`;
 * - lowercase — **ancillary**: safe to ignore; an unknown one is skipped.
 *
 * Plain files keep the version 0 header, so pocket-db versions that predate
 * version 1 still open them; those versions refuse any version 1 file
 * ("Unsupported Pocket DB format version: 1"), which is required anyway for
 * an encrypted one.
 */

/** Size of the `dataStart` field that follows the 12-byte prefix in a version 1 header. */
export const DATA_START_FIELD_BYTES = 4;
/** Offset of the first header extension in a version 1 header. */
export const FIRST_EXTENSION_OFFSET = FILE_HEADER_BYTES + DATA_START_FIELD_BYTES;

/** A header extension: 4-character identifier and its payload. */
export interface HeaderExtension {
  /** 4 ASCII characters; uppercase first character = critical. */
  identifier: string;
  payload: Buffer;
}

/** A header extension as found in a file, with the offset of its payload. */
export interface ParsedHeaderExtension extends HeaderExtension {
  /** Absolute file offset of the first payload byte. */
  payloadOffset: number;
}

/** Result of {@link readFileHeader}. */
export interface ParsedFileHeader {
  /** `0` (12-byte header) or `1` (extended header). */
  formatMajor: number;
  serializationFormat: number;
  /** Offset of the first record: 12 for version 0, the stored `dataStart` for version 1. */
  dataStart: number;
  /** Header extensions in file order (empty for version 0). */
  extensions: ParsedHeaderExtension[];
  /** The whole header area, bytes `[0, dataStart)`. */
  raw: Buffer;
}

/** An encoded version 1 header and where each extension's payload starts. */
export interface EncodedFileHeader {
  bytes: Buffer;
  /** Absolute payload offset of each extension, in the order given. */
  payloadOffsets: number[];
}

/**
 * `true` when a reader that does not know the extension `identifier` must
 * refuse the file: its first character is an uppercase ASCII letter.
 */
export function isCriticalExtension(identifier: string): boolean {
  const first = identifier.charCodeAt(0);
  return first >= 0x41 && first <= 0x5a;
}

/** Encodes the 12-byte prefix shared by both header versions. */
export function encodeHeaderPrefix(formatMajor: number, serializationFormat: number): Buffer {
  const header = Buffer.alloc(FILE_HEADER_BYTES);
  const minor = formatMajor === FORMAT_MAJOR_VERSION ? FORMAT_MINOR_VERSION : FORMAT_MINOR_VERSION_EXTENDED;

  MAGIC_HEADER_BYTES.copy(header, 0);
  header.writeUInt8(formatMajor, MAGIC_HEADER_BYTES.byteLength);
  header.writeUInt8(minor, MAGIC_HEADER_BYTES.byteLength + 1);
  header.writeUInt8(serializationFormat, MAGIC_HEADER_BYTES.byteLength + 2);
  header.writeUInt8(SERIALIZATION_VERSION, MAGIC_HEADER_BYTES.byteLength + 3);
  return header;
}

/**
 * Encodes a header for a new file: the 12-byte version 0 header when there
 * is no extension, otherwise a version 1 header holding `extensions` in the
 * given order. Payloads are zero-padded to 4-byte alignment.
 *
 * @throws Error on an identifier that is not 4 ASCII letters or digits.
 */
export function encodeFileHeader(serializationFormat: number, extensions: HeaderExtension[] = []): EncodedFileHeader {
  if (extensions.length === 0) {
    return { bytes: encodeHeaderPrefix(FORMAT_MAJOR_VERSION, serializationFormat), payloadOffsets: [] };
  }

  const parts: Buffer[] = [encodeHeaderPrefix(FORMAT_MAJOR_VERSION_EXTENDED, serializationFormat), Buffer.alloc(DATA_START_FIELD_BYTES)];
  const payloadOffsets: number[] = [];
  let offset = FIRST_EXTENSION_OFFSET;

  for (const extension of extensions) {
    assertExtensionIdentifier(extension.identifier);
    const paddedLength = alignTo4Bytes(extension.payload.byteLength);
    const record = Buffer.alloc(OPERATION_HEADER_BYTES + paddedLength + OPERATION_CRC32_BYTES);

    record.write(extension.identifier, 0, "latin1");
    record.writeUInt32BE(paddedLength, OPERATION_IDENTIFIER_BYTES);
    extension.payload.copy(record, OPERATION_HEADER_BYTES);
    record.writeUInt32BE(crc32(record.subarray(0, OPERATION_HEADER_BYTES + paddedLength)), OPERATION_HEADER_BYTES + paddedLength);

    payloadOffsets.push(offset + OPERATION_HEADER_BYTES);
    parts.push(record);
    offset += record.byteLength;
  }

  const bytes = Buffer.concat(parts);
  bytes.writeUInt32BE(bytes.byteLength, FILE_HEADER_BYTES);
  return { bytes, payloadOffsets };
}

/**
 * Reads and validates the header of an existing file: magic, format version,
 * serialization format and version, and for version 1 the `dataStart` field
 * and every extension (each CRC-checked; they must exactly fill the area up
 * to `dataStart`). Unknown ancillary extensions are returned like the others;
 * unknown critical extensions are rejected by the caller, which knows which
 * ones it supports.
 *
 * @param fd             Open file descriptor.
 * @param supportedFormats Accepted serialization format bytes.
 * @throws Error on any invalid or unsupported header.
 */
export function readFileHeader(fd: number, supportedFormats: ReadonlySet<number>): ParsedFileHeader {
  const prefix = readHeaderBytes(fd, FILE_HEADER_BYTES, 0);

  if (prefix === null) {
    throw new Error("Invalid Pocket DB file: header too short.");
  }

  if (!prefix.subarray(0, MAGIC_HEADER_BYTES.byteLength).equals(MAGIC_HEADER_BYTES)) {
    throw new Error(`Invalid Pocket DB file: expected "${MAGIC_HEADER}" header.`);
  }

  const formatMajor = prefix.readUInt8(MAGIC_HEADER_BYTES.byteLength);

  if (formatMajor !== FORMAT_MAJOR_VERSION && formatMajor !== FORMAT_MAJOR_VERSION_EXTENDED) {
    throw new Error(`Unsupported Pocket DB format version: ${formatMajor}.`);
  }

  const serializationFormat = prefix.readUInt8(MAGIC_HEADER_BYTES.byteLength + 2);

  if (!supportedFormats.has(serializationFormat)) {
    throw new Error(`Unsupported serialization format: ${String.fromCharCode(serializationFormat)}.`);
  }

  const serializationVersion = prefix.readUInt8(MAGIC_HEADER_BYTES.byteLength + 3);

  if (serializationVersion !== SERIALIZATION_VERSION) {
    throw new Error(`Unsupported serialization version: ${serializationVersion}.`);
  }

  if (formatMajor === FORMAT_MAJOR_VERSION) {
    return { formatMajor, serializationFormat, dataStart: FILE_HEADER_BYTES, extensions: [], raw: prefix };
  }

  const dataStartField = readHeaderBytes(fd, DATA_START_FIELD_BYTES, FILE_HEADER_BYTES);

  if (dataStartField === null) {
    throw new Error("Invalid Pocket DB file: extended header too short.");
  }

  const dataStart = dataStartField.readUInt32BE(0);

  if (dataStart < FIRST_EXTENSION_OFFSET || dataStart % 4 !== 0) {
    throw new Error(`Invalid Pocket DB file: invalid data start offset ${dataStart}.`);
  }

  const raw = readHeaderBytes(fd, dataStart, 0);

  if (raw === null) {
    throw new Error("Invalid Pocket DB file: extended header too short.");
  }

  return { formatMajor, serializationFormat, dataStart, extensions: parseExtensions(raw), raw };
}

/**
 * Bytes of the header that the encryption key check authenticates: the whole
 * header area except the key check's own nonce and tag and the CRC32 of the
 * `ENC1` record that follows them (that CRC depends on the tag, so it cannot
 * be part of what the tag covers). Every other header byte, including
 * `dataStart` and every other extension, is therefore authenticated.
 *
 * @param raw             Header area, bytes `[0, dataStart)`.
 * @param excludedOffset  Absolute offset of the first excluded byte.
 * @param excludedLength  Number of excluded bytes.
 */
export function headerAuthenticatedData(raw: Buffer, excludedOffset: number, excludedLength: number): Buffer {
  return Buffer.concat([raw.subarray(0, excludedOffset), raw.subarray(excludedOffset + excludedLength)]);
}

/** Parses the extension records of a version 1 header area. */
function parseExtensions(raw: Buffer): ParsedHeaderExtension[] {
  const extensions: ParsedHeaderExtension[] = [];
  let offset = FIRST_EXTENSION_OFFSET;

  while (offset < raw.byteLength) {
    if (offset + OPERATION_HEADER_BYTES + OPERATION_CRC32_BYTES > raw.byteLength) {
      throw new Error("Invalid Pocket DB file: truncated header extension.");
    }

    const payloadLength = raw.readUInt32BE(offset + OPERATION_IDENTIFIER_BYTES);
    const end = offset + OPERATION_HEADER_BYTES + payloadLength + OPERATION_CRC32_BYTES;

    if (end > raw.byteLength) {
      throw new Error("Invalid Pocket DB file: header extension runs past the data start offset.");
    }

    const checksumStart = end - OPERATION_CRC32_BYTES;

    if (crc32(raw.subarray(offset, checksumStart)) !== raw.readUInt32BE(checksumStart)) {
      throw new Error("Invalid Pocket DB file: header extension CRC32 mismatch.");
    }

    extensions.push({
      identifier: raw.toString("latin1", offset, offset + OPERATION_IDENTIFIER_BYTES),
      payload: Buffer.from(raw.subarray(offset + OPERATION_HEADER_BYTES, checksumStart)),
      payloadOffset: offset + OPERATION_HEADER_BYTES
    });
    offset = end;
  }

  return extensions;
}

/** Reads exactly `length` bytes at `position`, or returns `null` if the file is shorter. */
function readHeaderBytes(fd: number, length: number, position: number): Buffer | null {
  const buffer = Buffer.alloc(length);
  let bytesRead = 0;

  while (bytesRead < length) {
    const read = readSync(fd, buffer, bytesRead, length - bytesRead, position + bytesRead);
    if (read === 0) return null;
    bytesRead += read;
  }

  return buffer;
}

/** @throws Error unless `identifier` is exactly 4 ASCII letters or digits. */
function assertExtensionIdentifier(identifier: string): void {
  if (!/^[A-Za-z][A-Za-z0-9]{3}$/.test(identifier)) {
    throw new Error(`Invalid header extension identifier "${identifier}": expected 4 ASCII letters or digits.`);
  }
}
