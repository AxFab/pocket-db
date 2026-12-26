import { closeSync, existsSync, fsyncSync, fstatSync, ftruncateSync, openSync, readSync, writeSync } from "node:fs";
import {
  FILE_HEADER_BYTES,
  OPERATION_CRC32_BYTES,
  OPERATION_HEADER_BYTES,
  OPERATION_IDENTIFIER_BYTES,
  PUT_DOCUMENT_OPERATION,
  DOCUMENT_IDENTIFIER_BYTES,
  SERIALIZATION_FORMAT,
  SERIALIZATION_FORMAT_AMF3,
  SERIALIZATION_FORMAT_BSON,
  TRANSACTION_BEGIN_OPERATION,
  TRANSACTION_COMMIT_OPERATION
} from "./constants.js";
import {
  decodeOperationRecordView,
  encodeOperationRecord,
  readOperationFromBuffer,
  readOperationViewFromBuffer,
  type OperationRecord
} from "./operation-record.js";
import type { DurabilityMode } from '../types.js'
import {
  ENCRYPTION_EXTENSION_ID,
  KEY_CHECK_EXCLUDED_BYTES,
  KEY_CHECK_NONCE_OFFSET,
  RecordCipher,
  type EncryptionKey,
  type ScryptParameters
} from "./encryption.js";
import { assertMaxReadBytes, DEFAULT_MAX_READ_BYTES, WindowedRecordReader } from "./windowed-reader.js";
import {
  encodeFileHeader,
  headerAuthenticatedData,
  isCriticalExtension,
  readFileHeader,
  type ParsedFileHeader
} from "./file-header.js";

/** Serialization format bytes this version can read. */
const SUPPORTED_SERIALIZATION_FORMATS: ReadonlySet<number> = new Set([
  SERIALIZATION_FORMAT,
  SERIALIZATION_FORMAT_BSON,
  SERIALIZATION_FORMAT_AMF3
]);

/**
 * Header extensions this version understands. An unknown extension whose
 * identifier starts with an uppercase letter (critical) fails `open()`; an
 * unknown lowercase one (ancillary) is ignored. See `file-header.ts`.
 */
const KNOWN_HEADER_EXTENSIONS: ReadonlySet<string> = new Set([ENCRYPTION_EXTENSION_ID]);


/**
 * Upper bound on the `length` passed to a single `readSync` call by
 * {@link readExact}.
 *
 * Node's `fs.readSync` coerces `length` to a signed 32-bit integer and rejects
 * anything above `kIoMaxLength` (2^31 - 1): a single request of 2GiB or more
 * throws `RangeError [ERR_OUT_OF_RANGE]` even though the target `Buffer`
 * itself can be that large. `readExact` therefore splits every read into
 * syscalls of at most this many bytes.
 *
 * This bounds the size of each syscall only, not memory: the destination
 * buffer is still allocated at its full length up front. 512MiB keeps a wide
 * margin below the platform limit while remaining far larger than any read
 * where per-syscall overhead could matter.
 */
export const MAX_READ_CHUNK_BYTES = 512 * 1024 * 1024;

/** Identity prefix of a `put1` payload: 4-byte collection id + 12-byte document id. */
const PUT_IDENTITY_BYTES = 4 + DOCUMENT_IDENTIFIER_BYTES;

/**
 * Encryption requested from {@link FileStorage.open} (ADR 0025).
 *
 * - `{ key }` — the caller's key material. Required to open an existing
 *   encrypted file; creates an encrypted file when the file does not exist.
 *   `scrypt` overrides the passphrase KDF cost of a **new** file (tests use a
 *   low cost; the default is the OWASP minimum).
 * - `{ cipher }` — reuse the data key and encryption header of another open
 *   file (only when creating a file: `cloneToFile()` keeping the source key,
 *   without paying the key derivation again).
 */
/** Options of {@link FileStorage.readOperations}. */
export interface ReadOperationsOptions {
  /**
   * On an encrypted file, yield `put1` records with only their 16-byte
   * identity (collection id + document id) as `payload`, decrypted without
   * authentication ({@link RecordCipher.peekPrefix}), and `identityOnly: true`.
   * For scans that only need identities (replay, stats, compaction
   * liveness): about 7x cheaper per record than a full decryption. Ignored on
   * a plain file. Other records are always fully decrypted and authenticated.
   */
  putIdentityOnly?: boolean;
}

/** A record yielded by {@link FileStorage.readOperations}. */
export interface ScannedOperation extends OperationRecord {
  offset: number;
  byteLength: number;
  /** `true` when `payload` is only the unauthenticated identity (see {@link ReadOperationsOptions}). */
  identityOnly?: boolean;
}

export type StorageEncryption =
  | { key: EncryptionKey; scrypt?: ScryptParameters }
  | { cipher: RecordCipher };

export class FileStorage {
  private currentOffset: number;
  private tornTailRecovered = false;
  private tornTailBytes = 0;

  private constructor(
    private readonly fd: number,
    readonly path: string,
    initialOffset: number,
    private readonly durability: DurabilityMode,
    /** Raw byte value of the serialization format field in the file header. */
    readonly serializationFormat: number,
    /**
     * Upper bound of every read window: replay ({@link readOperations}) and
     * multi-record reads ({@link createRecordReader}). See the `maxReadBytes`
     * open option and [ADR 0021](../../docs/adr/0021-bounded-windowed-reads.md).
     */
    readonly maxReadBytes: number = DEFAULT_MAX_READ_BYTES,
    /**
     * Payload cipher of an encrypted file, `null` for a plain file. When set,
     * every payload is sealed on append and opened (decrypted and
     * authenticated) on read, so every layer above sees plaintext payloads.
     */
    readonly cipher: RecordCipher | null = null,
    /**
     * File offset of the first record: 12 for a version 0 header, the
     * header's `dataStart` field for a version 1 (extended) header. Every
     * scan of the log (replay, stats, compaction) starts here.
     */
    readonly dataStart: number = FILE_HEADER_BYTES
  ) {
    this.currentOffset = initialOffset;
  }

  /**
   * Current size of the file on disk in bytes (file header + every record).
   * Maintained in memory, so reading it costs no syscall.
   */
  get size(): number {
    return this.currentOffset;
  }

  /** `true` when the file is encrypted (ADR 0025). */
  get encrypted(): boolean {
    return this.cipher !== null;
  }

  /**
   * `true` once {@link readOperations} has discarded an incomplete or
   * corrupt trailing record, or {@link discardUncommittedTail} an uncommitted
   * trailing batch — evidence that a process crashed mid-append on
   * a previous run (see [ADR 0019](../../docs/adr/0019-torn-tail-recovery-on-open.md)
   * and `docs/storage.md`'s Corruption Policy). This can only become `true`
   * during the very first replay pass after `open()` (`PocketDatabase`'s
   * constructor calling `loadCollections()`): that pass truncates the file
   * to its last valid record, so every later `readOperations()` call in the
   * same process (from `stats()`/`compact()`) runs against an already-clean
   * file and never trips this path again.
   */
  get recovered(): boolean {
    return this.tornTailRecovered;
  }

  /**
   * Number of trailing bytes discarded by the recovery described above.
   * `0` when {@link recovered} is `false`.
   */
  get recoveredBytes(): number {
    return this.tornTailBytes;
  }

  /**
   * Open or create a database file at `path`.
   *
   * @param path - Filesystem path to the `.pdb` file.
   * @param durability - fsync policy (`"relaxed"` by default).
   * @param newFileFormatByte - Serialization format byte to write into the
   *   header when **creating** a new file.  Ignored when opening an existing
   *   file (the format is read from the existing header instead).
   *   Defaults to {@link SERIALIZATION_FORMAT} (`'j'` = JSON).
   * @param maxReadBytes - Upper bound of every read window.
   * @param encryption - Encryption key (or cipher to share), see
   *   {@link StorageEncryption}. A new file is created encrypted when given.
   *   An existing encrypted file requires it; giving it for an existing plain
   *   file throws (use `cloneToFile(path, { encryptionKey })` to encrypt a
   *   copy instead).
   * @throws Error on an invalid header, a missing or wrong key.
   */
  static open(
    path: string,
    durability: DurabilityMode = "relaxed",
    newFileFormatByte: number = SERIALIZATION_FORMAT,
    maxReadBytes: number = DEFAULT_MAX_READ_BYTES,
    encryption?: StorageEncryption
  ): FileStorage {
    assertMaxReadBytes(maxReadBytes);

    if (!existsSync(path)) {
      // Derive the key (possibly slow, scrypt) before creating the file, so a
      // bad key never leaves an empty file behind.
      const cipher = encryption === undefined ? null
        : "cipher" in encryption ? encryption.cipher
        : RecordCipher.create(encryption.key, encryption.scrypt);
      const header = encodeNewFileHeader(newFileFormatByte, cipher);

      const fd = openSync(path, "wx+");
      writeAll(fd, header, 0);
      return new FileStorage(fd, path, header.byteLength, durability, newFileFormatByte, maxReadBytes, cipher, header.byteLength);
    }

    const fd = openSync(path, "r+");
    let header: ParsedFileHeader;
    let cipher: RecordCipher | null;

    try {
      header = readFileHeader(fd, SUPPORTED_SERIALIZATION_FORMATS);
      cipher = openFileCipher(path, header, encryption);
    } catch (err) {
      closeSync(fd);
      throw err;
    }

    const fileSize = fstatSync(fd).size;
    return new FileStorage(fd, path, fileSize, durability, header.serializationFormat, maxReadBytes, cipher, header.dataStart);
  }

  close(): void {
    closeSync(this.fd);
  }

  /**
   * Flushes every byte written so far to stable storage (`fsync`), whatever
   * the {@link DurabilityMode}. Used by `cloneToFile()`, which always makes
   * the finished clone durable once, at the end.
   */
  sync(): void {
    fsyncSync(this.fd);
  }

  /**
   * Appends one record at the end of the log and returns its offset. On an
   * encrypted file the payload is sealed first (bound to its identifier and
   * offset), so `payload` is always the plaintext.
   */
  appendOperation(identifier: Buffer, payload: Buffer): number {
    const offset = this.currentOffset;
    const record = encodeOperationRecord({ identifier, payload: this.sealPayload(identifier, payload, offset) });

    writeAll(this.fd, record, offset);
    this.currentOffset += record.byteLength;

    if (this.durability === "strict") {
      fsyncSync(this.fd);
    }

    return offset;
  }

  /**
   * Writes the record `identifier` + `payload` at `offset`, **in place**,
   * without moving the end of the log. Used by in-place compaction on an
   * encrypted file: a moved record must be sealed again for its new offset
   * (its old seal is bound to the old one). The rewritten record has the same
   * length as the original, since sealing adds a constant overhead.
   *
   * @param payload Plaintext payload (sealed here on an encrypted file).
   * @returns The record's byte length on disk.
   */
  writeOperationAt(offset: number, identifier: Buffer, payload: Buffer): number {
    const record = encodeOperationRecord({ identifier, payload: this.sealPayload(identifier, payload, offset) });
    writeAll(this.fd, record, offset);
    return record.byteLength;
  }

  /**
   * Decrypts and authenticates the payload of a record read from disk at
   * `offset`. Returns `payload` unchanged on a plain file.
   *
   * @throws Error when authentication fails (see {@link RecordCipher.open}).
   */
  openPayload(identifier: Buffer, payload: Buffer, offset: number): Buffer {
    return this.cipher === null ? payload : this.cipher.open(identifier, payload, offset);
  }

  /** Seals `payload` for `offset` on an encrypted file; identity otherwise. */
  private sealPayload(identifier: Buffer, payload: Buffer, offset: number): Buffer {
    return this.cipher === null ? payload : this.cipher.seal(identifier, payload, offset);
  }

  /**
   * Reads and validates the single record starting at `offset`.
   *
   * Two reads: the 8-byte header first (the payload length is only known once
   * it is read), then payload and CRC32 together, since they are contiguous on
   * disk (`[payload][crc32]`) — one syscall instead of two, straight into the
   * buffer that already holds the header, so no `Buffer.concat` copy either.
   * See [ADR 0015](../../docs/adr/0015-lockfree-readonly-sessions.md).
   *
   * @throws Error on a short read (end of file) or a CRC32 mismatch.
   */
  readOperationAtOffset(offset: number): OperationRecord {
    const header = readExact(this.fd, OPERATION_HEADER_BYTES, offset);
    const payloadLength = header.readUInt32BE(OPERATION_IDENTIFIER_BYTES);
    const byteLength = OPERATION_HEADER_BYTES + payloadLength + OPERATION_CRC32_BYTES;
    const record = Buffer.allocUnsafe(byteLength);

    header.copy(record, 0);
    readExactInto(
      this.fd,
      record.subarray(OPERATION_HEADER_BYTES),
      payloadLength + OPERATION_CRC32_BYTES,
      offset + OPERATION_HEADER_BYTES
    );

    // Views, not copies: `record` was allocated for this call only and is
    // never reused, so the payload can point into it (one copy fewer per read,
    // plain or encrypted; on an encrypted file the decryption below makes the
    // only copy).
    const checksumStart = OPERATION_HEADER_BYTES + payloadLength;
    const operation = decodeOperationRecordView(
      record.subarray(0, checksumStart),
      record.subarray(checksumStart)
    );

    return {
      identifier: operation.identifier,
      payload: this.openPayload(operation.identifier, operation.payload, offset),
      byteLength
    };
  }

  /**
   * Appends a batch of records wrapped in a `txnb`/`txnc` envelope (ADR 0005).
   *
   * If anything throws before the commit record is written (disk full, a
   * document the encoder rejects, ...), the file is truncated back to where
   * the batch started and the error is rethrown. Without this, the open `txnb`
   * would stay in the log and swallow every later write on the next replay.
   *
   * @param appendRecords Appends the records of the batch, with
   *   {@link appendOperation}. Must not update in-memory state: the caller
   *   does that once this method has returned.
   */
  appendTransaction(appendRecords: () => void): void {
    const begin = this.currentOffset;

    try {
      this.appendOperation(TRANSACTION_BEGIN_OPERATION, Buffer.alloc(0));
      appendRecords();
      this.appendOperation(TRANSACTION_COMMIT_OPERATION, Buffer.alloc(0));
    } catch (error) {
      try {
        this.truncateDurably(begin);
      } catch {
        // The original error matters more. If the truncation itself failed,
        // the next open() discards the uncommitted batch (ADR 0026).
      }

      throw error;
    }
  }

  readRawBytes(offset: number, length: number): Buffer {
    return readExact(this.fd, length, offset);
  }

  /**
   * Reads exactly `length` raw bytes at file `offset` into `target`, starting
   * at `target[0]`. Lets callers reuse one buffer across many reads (the
   * windowed reader does, to avoid allocating a new multi-MB buffer per
   * window, which would make V8 run full GCs on external-memory pressure).
   *
   * @throws Error if `target` is shorter than `length` or the file ends first.
   */
  readRawBytesInto(target: Buffer, offset: number, length: number): void {
    if (length > target.length) {
      throw new RangeError("readRawBytesInto: target buffer is too small.");
    }

    readExactInto(this.fd, target, length, offset);
  }

  writeRawAt(offset: number, data: Buffer): void {
    writeAll(this.fd, data, offset);
  }

  truncateTo(newSize: number): void {
    ftruncateSync(this.fd, newSize);
    this.currentOffset = newSize;
  }

  /**
   * {@link truncateTo}, followed by an fsync in `"strict"` durability, so that
   * bytes removed from the log cannot reappear after a power loss.
   */
  private truncateDurably(newSize: number): void {
    this.truncateTo(newSize);

    if (this.durability === "strict") {
      fsyncSync(this.fd);
    }
  }

  /**
   * Creates a reader for a known set of records, given their start offsets in
   * ascending order. Records close to each other are read together in bounded
   * windows (at most {@link maxReadBytes}, starting small and growing); isolated
   * records are read on their own. See {@link WindowedRecordReader} and
   * [ADR 0021](../../docs/adr/0021-bounded-windowed-reads.md), which replaces
   * the former single span read (`readBulkRange`, ADR 0016).
   *
   * @param offsets Ascending record start offsets. Not copied.
   */
  createRecordReader(offsets: readonly number[]): WindowedRecordReader {
    return new WindowedRecordReader(this, offsets, this.maxReadBytes);
  }

  /**
   * Reads and parses operation records sequentially, without ever holding the
   * whole log in memory at once.
   *
   * Maintains a sliding read window of `chunkBytes` (default
   * {@link maxReadBytes}): it fills the window from disk,
   * yields every record it can fully satisfy from what's buffered, then
   * refills once the remainder can't cover the next record. A single record
   * larger than `chunkBytes` still works correctly — the window grows just
   * enough to hold that one record and shrinks back on the next refill. Peak
   * memory is therefore O(chunkBytes + largest single record), not O(file
   * size) — see `docs/adr/0016-bounded-candidate-range-read.md`'s sibling
   * decision on bounded replay memory.
   *
   * **Torn-tail recovery.** If the log ends with an incomplete record — too
   * few bytes for even a header, or a declared length that runs past the end
   * of the file — that is treated as a crash mid-`appendOperation` on a
   * previous run rather than an error: the file is truncated back to the
   * last valid record (via {@link truncateTo}) and the generator ends
   * cleanly, as if that had always been the end of the log. A CRC32 mismatch
   * on a record whose full declared length *is* present gets the same
   * treatment only when nothing valid follows it (relaxed durability can
   * leave a trailing record's bytes zero-filled or partially flushed after a
   * power loss even though the file's apparent length already covers it).
   * {@link recovered}/{@link recoveredBytes} report whether this happened.
   * A CRC mismatch on a record that is *not* the last one in the file is left
   * to throw — see [ADR 0019](../../docs/adr/0019-torn-tail-recovery-on-open.md).
   *
   * **Encryption.** On an encrypted file each yielded payload is decrypted
   * and authenticated (ADR 0025); an authentication failure throws, it is
   * never treated as a torn tail. With `options.putIdentityOnly`, `put1`
   * records only carry their peeked identity (see {@link ReadOperationsOptions}).
   *
   * Every current consumer (`loadCollections`, `computeStorageStats`,
   * `compact`) already iterates with a plain `for...of` and never relied on
   * random access or `.length`, so this generator is a drop-in replacement
   * for the previous "read the whole log into one Buffer, parse every record
   * into an array" implementation — no caller changes required. `identifier`
   * and `payload` on each yielded record are independent copies (see
   * {@link readOperationFromBuffer}), so callers may hold onto them past the
   * next window refill without risk of the underlying window buffer changing
   * under them.
   */
  *readOperations(
    chunkBytes: number = this.maxReadBytes,
    options: ReadOperationsOptions = {}
  ): Generator<ScannedOperation> {
    const peekIdentity = this.cipher !== null && options.putIdentityOnly === true;
    const end = this.currentOffset;
    let fileOffset = this.dataStart;
    let window: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    const fill = (minBytes: number): boolean => {
      while (window.length < minBytes) {
        const remaining = end - (fileOffset + window.length);
        if (remaining <= 0) {
          return window.length >= minBytes;
        }

        const readLength = Math.min(Math.max(chunkBytes, minBytes - window.length), remaining);
        const next = readExact(this.fd, readLength, fileOffset + window.length);
        window = window.length === 0 ? next : Buffer.concat([window, next]);
      }

      return true;
    };

    while (true) {
      if (!fill(OPERATION_HEADER_BYTES)) {
        if (window.length === 0) break;
        this.recoverTornTail(fileOffset, end);
        return;
      }

      const payloadLength = window.readUInt32BE(OPERATION_IDENTIFIER_BYTES);
      const recordLength = OPERATION_HEADER_BYTES + payloadLength + OPERATION_CRC32_BYTES;

      if (!fill(recordLength)) {
        this.recoverTornTail(fileOffset, end);
        return;
      }

      let operation: OperationRecord & { byteLength: number };

      try {
        // On an encrypted file, parse views: the payload is decrypted (or its
        // identity peeked) into a new buffer below, so copying the sealed
        // bytes out of the window first would be wasted work.
        operation = this.cipher === null ? readOperationFromBuffer(window, 0) : readOperationViewFromBuffer(window, 0);
      } catch (err) {
        // The record's full declared length made it to disk, but decoding it
        // failed (CRC32 mismatch) — still a torn write if it is the very
        // last record in the file, per the recovery scope documented above.
        if (fileOffset + recordLength >= end) {
          this.recoverTornTail(fileOffset, end);
          return;
        }
        throw err;
      }

      // Decrypted outside the try above: an authentication failure is never a
      // torn write (the CRC32 of the sealed bytes was valid), so it must throw
      // rather than truncate the record away.
      if (this.cipher !== null) {
        // The identifier is a view of the window: give callers their own copy.
        operation.identifier = Buffer.from(operation.identifier);
      }

      if (peekIdentity && operation.identifier.equals(PUT_DOCUMENT_OPERATION)) {
        operation.payload = this.cipher!.peekPrefix(operation.payload, PUT_IDENTITY_BYTES);
        yield { ...operation, offset: fileOffset, identityOnly: true };
      } else {
        operation.payload = this.openPayload(operation.identifier, operation.payload, fileOffset);
        yield { ...operation, offset: fileOffset };
      }

      fileOffset += recordLength;
      window = window.subarray(recordLength);
    }
  }

  /**
   * Discards an incomplete or corrupt trailing record by truncating the file
   * back to `validOffset` (the offset the bad record started at — i.e. the
   * end of the last known-good record), and records that a recovery
   * happened. Only ever called from {@link readOperations} for a record at
   * the true end of the file, so nothing valid after it is ever at risk.
   */
  private recoverTornTail(validOffset: number, priorEnd: number): void {
    this.truncateDurably(validOffset);
    this.tornTailRecovered = true;
    this.tornTailBytes += priorEnd - validOffset;
  }

  /**
   * Discards a trailing batch that was never committed: truncates the file
   * back to `beginOffset`, the offset of its `txnb`. Called at the end of
   * replay, possibly after {@link readOperations} already removed a torn
   * record from the same batch; {@link recoveredBytes} counts both.
   */
  discardUncommittedTail(beginOffset: number): void {
    this.recoverTornTail(beginOffset, this.currentOffset);
  }
}

/**
 * Encodes the header of a new file: the 12-byte version 0 header for a plain
 * file, or a version 1 header with an `ENC1` extension for an encrypted one.
 * The `ENC1` key check authenticates the final header bytes, so the header is
 * laid out once with a placeholder payload, its authenticated bytes taken
 * (they never include the key-check nonce/tag/CRC), then the real payload is
 * encoded in its place.
 */
function encodeNewFileHeader(serializationFormat: number, cipher: RecordCipher | null): Buffer {
  if (cipher === null) {
    return encodeFileHeader(serializationFormat).bytes;
  }

  const draft = encodeFileHeader(serializationFormat, [
    { identifier: ENCRYPTION_EXTENSION_ID, payload: cipher.placeholderPayload() }
  ]);
  const authenticated = headerAuthenticatedData(
    draft.bytes,
    draft.payloadOffsets[0] + KEY_CHECK_NONCE_OFFSET,
    KEY_CHECK_EXCLUDED_BYTES
  );

  return encodeFileHeader(serializationFormat, [
    { identifier: ENCRYPTION_EXTENSION_ID, payload: cipher.extensionPayload(authenticated) }
  ]).bytes;
}

/**
 * Checks the header extensions of an existing file and opens its payload
 * cipher, enforcing that the caller's key matches the file: an unknown
 * critical extension is refused, an encrypted file needs a key, a plain file
 * refuses one (silently opening it unencrypted would give a false sense of
 * protection).
 *
 * @returns The cipher of an encrypted file, `null` for a plain one.
 */
function openFileCipher(
  path: string,
  header: ParsedFileHeader,
  encryption: StorageEncryption | undefined
): RecordCipher | null {
  for (const extension of header.extensions) {
    if (!KNOWN_HEADER_EXTENSIONS.has(extension.identifier) && isCriticalExtension(extension.identifier)) {
      throw new Error(
        `pocket-db: "${path}" requires header extension "${extension.identifier}", ` +
        "which this version does not support."
      );
    }
  }

  const encryptionExtensions = header.extensions.filter((extension) => extension.identifier === ENCRYPTION_EXTENSION_ID);

  if (encryptionExtensions.length > 1) {
    throw new Error(`Invalid Pocket DB file: more than one ${ENCRYPTION_EXTENSION_ID} header extension.`);
  }

  const extension = encryptionExtensions[0];

  if (extension === undefined) {
    if (encryption !== undefined) {
      throw new Error(
        `pocket-db: "${path}" is not encrypted but an encryption key was given. ` +
        "Use cloneToFile(path, { encryptionKey }) to write an encrypted copy."
      );
    }
    return null;
  }

  if (encryption === undefined) {
    throw new Error(`pocket-db: "${path}" is encrypted: pass the encryptionKey option to open it.`);
  }

  if (!("key" in encryption)) {
    throw new Error("pocket-db: an existing encrypted file must be opened with a key, not a shared cipher.");
  }

  const authenticated = headerAuthenticatedData(
    header.raw,
    extension.payloadOffset + KEY_CHECK_NONCE_OFFSET,
    KEY_CHECK_EXCLUDED_BYTES
  );
  return RecordCipher.fromExtension(extension.payload, encryption.key, authenticated);
}

function writeAll(fd: number, buffer: Buffer, position: number): void {
  let written = 0;

  while (written < buffer.byteLength) {
    written += writeSync(fd, buffer, written, buffer.byteLength - written, position + written);
  }
}

/**
 * Reads exactly `length` bytes starting at file offset `position`.
 *
 * Loops over partial reads until the buffer is full and throws if end-of-file
 * is reached first. Each underlying `readSync` call requests at most
 * `maxChunkBytes` bytes (default {@link MAX_READ_CHUNK_BYTES}), so ranges of
 * 2GiB or more do not hit Node's per-call `length` limit.
 *
 * The buffer is allocated uninitialized: every byte is either overwritten by
 * a read or the function throws before returning it.
 *
 * Exported for tests only (to exercise chunking with a small `maxChunkBytes`);
 * not part of the public API.
 *
 * @param fd            Open file descriptor.
 * @param length        Number of bytes to read.
 * @param position      Absolute file offset of the first byte.
 * @param maxChunkBytes Maximum `length` requested per `readSync` call.
 */
export function readExact(
  fd: number,
  length: number,
  position: number,
  maxChunkBytes: number = MAX_READ_CHUNK_BYTES
): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  readExactInto(fd, buffer, length, position, maxChunkBytes);
  return buffer;
}

/**
 * Same as {@link readExact}, into a caller-provided buffer: fills
 * `buffer[0, length)` from file offset `position`, with each `readSync` call
 * capped at `maxChunkBytes`.
 *
 * @throws Error on a non-positive `maxChunkBytes`, or if the file ends first.
 */
export function readExactInto(
  fd: number,
  buffer: Buffer,
  length: number,
  position: number,
  maxChunkBytes: number = MAX_READ_CHUNK_BYTES
): void {
  if (!Number.isInteger(maxChunkBytes) || maxChunkBytes <= 0) {
    throw new Error("readExact: maxChunkBytes must be a positive integer.");
  }

  let bytesRead = 0;

  while (bytesRead < length) {
    const chunk = Math.min(length - bytesRead, maxChunkBytes);
    const currentRead = readSync(fd, buffer, bytesRead, chunk, position + bytesRead);

    if (currentRead === 0) {
      throw new Error("Invalid operation record: unexpected end of file.");
    }

    bytesRead += currentRead;
  }
}
