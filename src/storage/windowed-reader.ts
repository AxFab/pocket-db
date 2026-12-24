import { OPERATION_CRC32_BYTES, OPERATION_HEADER_BYTES, OPERATION_IDENTIFIER_BYTES } from "./constants.js";
import { readOperationFromBuffer, readOperationViewFromBuffer, type OperationRecord } from "./operation-record.js";

/**
 * Default upper bound, in bytes, of a single read window (and of the replay
 * window used by `FileStorage.readOperations()`). Exposed to callers as the
 * `maxReadBytes` open option. See [ADR 0021](../../docs/adr/0021-bounded-windowed-reads.md).
 */
export const DEFAULT_MAX_READ_BYTES = 8 * 1024 * 1024;

/**
 * Budget of the first window a {@link WindowedRecordReader} reads. Each later
 * window may be twice as large as the previous budget, up to `maxReadBytes`.
 * Starting small keeps a query that stops early (`findOne()`, a small `limit`)
 * cheap; doubling reaches the full window after a handful of reads on a scan.
 */
export const INITIAL_READ_BYTES = 64 * 1024;

/**
 * Two consecutive records are read in the same window only if their start
 * offsets are at most this far apart. Reading this many unused bytes costs
 * about as much as one extra syscall on an SSD: below it, merging is free;
 * above it, reading the records separately avoids reading dead space.
 */
export const MAX_READ_GAP_BYTES = 64 * 1024;

/**
 * The subset of `FileStorage` a {@link WindowedRecordReader} needs. Kept as an
 * interface so the reader has no access to the file descriptor itself and can
 * be tested against an instrumented source.
 */
export interface RecordSource {
  /** Current end of the log (exclusive), in bytes. */
  readonly size: number;
  /** Reads exactly `length` raw bytes at `offset` into `target[0, length)`. */
  readRawBytesInto(target: Buffer, offset: number, length: number): void;
  /** Reads and validates the single record starting at `offset` (payload already decrypted). */
  readOperationAtOffset(offset: number): OperationRecord;
  /**
   * Decrypts and authenticates the payload of a record parsed from a raw
   * window (ADR 0025). Optional: a source without it (plain storage, test
   * doubles) returns raw payloads as they are.
   */
  openPayload?(identifier: Buffer, payload: Buffer, offset: number): Buffer;
  /**
   * `true` when {@link openPayload} decrypts, i.e. always returns a new
   * buffer: the reader then parses records as views of its scratch buffer
   * and lets decryption make the only copy of each payload.
   */
  readonly encrypted?: boolean;
}

/**
 * Reads a known set of records, given their start offsets, through bounded
 * windows instead of one read per record or one read of the whole span.
 *
 * Callers pass the offsets **sorted in ascending order** and then call
 * {@link read} with an index into that array, normally in increasing order.
 * On a miss, the reader plans a window starting at the requested record and
 * extends it over the following offsets while
 *
 * - the distance between two consecutive record starts is at most
 *   {@link MAX_READ_GAP_BYTES}, and
 * - the window stays within the current budget (initially
 *   `min(INITIAL_READ_BYTES, maxReadBytes)`, doubled after every window, capped
 *   at `maxReadBytes`).
 *
 * A window that would contain a single record is not read as a window: the
 * record is read on its own, exactly its own bytes. The end of a window is the
 * start of the next requested record when it is close by (records never
 * overlap, so this bounds the last record exactly); at the end of a run it is
 * estimated, and a record that ends past the estimate is read on its own.
 *
 * Windows are read into one scratch buffer per reader, reused from window to
 * window and grown geometrically when a window needs more room. Allocating a
 * fresh multi-MB buffer per window made V8 run full GCs on external-memory
 * pressure (a full scan of a 290K-document collection was ~60% slower). Peak
 * memory is O(`maxReadBytes` + largest record), whatever the number of
 * records or the size of the file. Records returned own copies of their bytes
 * (see `readOperationFromBuffer`), so they stay valid when the scratch buffer
 * is overwritten by the next window.
 *
 * Reading an index out of order is allowed (it simply misses the current
 * window and plans a new one from there), but defeats the purpose: sort first.
 * A descending step in `offsets` ends a window, so the array may also be a
 * concatenation of ascending runs (the cursor's sorted batches), and it may
 * grow while the reader is in use (it is read by reference).
 */
export class WindowedRecordReader {
  private scratch: Buffer | null = null;
  /** View of `scratch` holding the current window, or `null`. */
  private window: Buffer | null = null;
  private windowStart = 0;
  private budget: number;

  /**
   * @param source       Storage to read from.
   * @param offsets      Record start offsets, ascending. Not copied: the caller
   *                     must not mutate the array while the reader is in use.
   * @param maxReadBytes Upper bound of a window, in bytes (positive integer).
   */
  constructor(
    private readonly source: RecordSource,
    private readonly offsets: readonly number[],
    private readonly maxReadBytes: number
  ) {
    assertMaxReadBytes(maxReadBytes);
    this.budget = Math.min(INITIAL_READ_BYTES, maxReadBytes);
  }

  /** Number of offsets this reader was created with. */
  get length(): number {
    return this.offsets.length;
  }

  /**
   * Returns the record at `offsets[index]`, from the current window when it
   * holds the whole record, otherwise after loading the window that starts at
   * this record (or reading the record on its own).
   */
  read(index: number): OperationRecord {
    const offset = this.offsets[index];

    if (offset === undefined) {
      throw new RangeError(`WindowedRecordReader: index ${index} is out of range.`);
    }

    const fromWindow = this.readFromWindow(offset);

    if (fromWindow !== null) {
      return fromWindow;
    }

    if (!this.loadWindow(index)) {
      return this.source.readOperationAtOffset(offset);
    }

    return this.readFromWindow(offset) ?? this.source.readOperationAtOffset(offset);
  }

  /**
   * Parses the record at `offset` from the current window, or returns `null`
   * if the window does not contain the whole record.
   */
  private readFromWindow(offset: number): OperationRecord | null {
    if (this.window === null || offset < this.windowStart) {
      return null;
    }

    const relative = offset - this.windowStart;

    if (relative + OPERATION_HEADER_BYTES > this.window.length) {
      return null;
    }

    const payloadLength = this.window.readUInt32BE(relative + OPERATION_IDENTIFIER_BYTES);
    const recordLength = OPERATION_HEADER_BYTES + payloadLength + OPERATION_CRC32_BYTES;

    if (relative + recordLength > this.window.length) {
      return null;
    }

    if (this.source.encrypted === true && this.source.openPayload !== undefined) {
      // Decrypt straight from the scratch buffer: the plaintext is a new
      // buffer, so the sealed bytes need no copy of their own. The 4-byte
      // identifier is copied, since the scratch buffer is reused.
      const view = readOperationViewFromBuffer(this.window, relative);
      const identifier = Buffer.from(view.identifier);
      return { identifier, payload: this.source.openPayload(identifier, view.payload, offset), offset };
    }

    const record = readOperationFromBuffer(this.window, relative);

    if (this.source.openPayload !== undefined) {
      record.payload = this.source.openPayload(record.identifier, record.payload, offset);
    }

    return { ...record, offset };
  }

  /**
   * Plans and reads the window starting at `offsets[index]`. Returns `false`
   * (and drops the previous window) when the window would hold a single
   * record, in which case the caller reads that record on its own.
   */
  private loadWindow(index: number): boolean {
    const start = this.offsets[index];
    const budget = this.budget;
    this.budget = Math.min(budget * 2, this.maxReadBytes);

    let last = index;

    while (last + 1 < this.offsets.length) {
      const next = this.offsets[last + 1];

      if (next < this.offsets[last] || next - this.offsets[last] > MAX_READ_GAP_BYTES || next - start >= budget) {
        break;
      }

      last += 1;
    }

    // Duplicate offsets at the end of the run do not make it a multi-record window.
    if (this.offsets[last] === start) {
      this.window = null;
      return false;
    }

    // The end of the last record is unknown until its header is read. Records
    // never overlap, so when the next requested record starts close by (the
    // window stopped on its budget), its start bounds the last record's end
    // exactly. Otherwise (end of the offsets, or a large gap) estimate it with
    // the average distance between record starts in this window; a record that
    // ends past the estimate is read on its own by `read()`.
    const lastStart = this.offsets[last];
    const next = this.offsets[last + 1];
    let end: number;

    if (next !== undefined && next > lastStart && next - lastStart <= MAX_READ_GAP_BYTES) {
      end = next;
    } else {
      const averageStride = Math.ceil((lastStart - start) / (last - index));
      end = lastStart + Math.max(averageStride, OPERATION_HEADER_BYTES);
    }

    end = Math.min(end, this.source.size);

    const length = end - start;

    if (this.scratch === null || this.scratch.length < length) {
      // Grow geometrically: windows double too, so this happens a handful of
      // times per reader at most.
      this.scratch = Buffer.allocUnsafe(Math.max(length, (this.scratch?.length ?? 0) * 2));
    }

    this.source.readRawBytesInto(this.scratch, start, length);
    this.window = this.scratch.subarray(0, length);
    this.windowStart = start;
    return true;
  }
}

/**
 * Validates a `maxReadBytes` value: a positive safe integer.
 * @throws Error when the value is not a positive integer.
 */
export function assertMaxReadBytes(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("maxReadBytes must be a positive integer.");
  }
}
