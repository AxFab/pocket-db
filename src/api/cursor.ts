import { evaluateCompiledQuery, type CompiledQuery, type DocumentRecord } from "../search/index.js";
import { compareDocuments, parseSortSpec, type SortDirection, type SortField } from "../search/sort.js";
import { PUT_DOCUMENT_OPERATION } from "../storage/constants.js";
import { decodePutDocumentPayload } from "../storage/document-operation.js";
import type { DocumentEncoder } from "../storage/encoding/document-encoder.js";
import type { FileStorage } from "../storage/file-storage.js";
import type { WindowedRecordReader } from "../storage/windowed-reader.js";
import type { DocumentCache } from "./document-cache.js";
import type { Cursor } from "./types.js";

export interface QueryCandidate {
  id: string;
  offset: number;
}

/**
 * Returns a copy of `candidates` sorted by file offset (ascending).
 *
 * Candidates come from an index snapshot in insertion order, which is mostly
 * ascending in offset but jumps to the end of the file for every updated
 * document. `Array.prototype.sort` (TimSort in V8) is close to linear on such
 * mostly-sorted input. Ties keep their relative order (stable sort).
 */
export function sortCandidatesByOffset(candidates: readonly QueryCandidate[]): QueryCandidate[] {
  return candidates.slice().sort((a, b) => a.offset - b.offset);
}

/**
 * Size of the first batch of candidates the unsorted path sorts by offset when
 * a `limit` is set. Each later batch is twice as large. Sorting the whole
 * snapshot up front would cost a `findOne()` on a large collection tens of
 * milliseconds before its first read; growing batches keep that first step
 * tiny, and a limited query that keeps reading (rare match) still ends up
 * sorting most candidates in large batches.
 */
export const INITIAL_SORT_BATCH = 64;

/**
 * Cursor over a snapshot of candidates.
 *
 * Candidates are read in **file order** through a {@link WindowedRecordReader}:
 * nearby records are read together in bounded windows that start small and
 * grow, isolated records are read on their own. See
 * [ADR 0021](../../docs/adr/0021-bounded-windowed-reads.md).
 *
 * Reading order of the unsorted path (`next()`):
 * - the match-all `skip()` fast path drops the first `skip` candidates of the
 *   snapshot without reading or sorting them (O(1), and stable across cursors
 *   as long as nothing is written between them);
 * - without `limit`, every remaining candidate is sorted by offset at once;
 * - with `limit`, remaining candidates are sorted in batches that double in
 *   size (64, 128, …): file order within a batch, snapshot order between
 *   batches. For a match-all query a batch never extends past what the limit
 *   still needs, so a page is exactly a slice of the snapshot.
 *
 * `count()` and the sorted path read every candidate in one offset-sorted
 * pass of their own, independent of how far `next()` has gone. The order of
 * unsorted results is unspecified.
 */
export class PocketCursor implements Cursor {
  private skippedMatches = 0;
  private returnedCount = 0;
  private limitCount: number | null = null;
  private skipCount = 0;
  private started = false;

  // Sort state — null means unsorted (fast path).
  private sortFields: SortField[] | null = null;
  private sortedBuffer: Record<string, unknown>[] | null = null;
  private sortedIndex = 0;

  // Unsorted path state. `ordered` holds the candidates in reading order
  // (concatenated offset-sorted batches) and `orderedOffsets` their offsets,
  // which the reader holds by reference and sees grow. `consumedCandidates`
  // counts snapshot candidates already moved into `ordered` (or dropped by the
  // skip fast path); `position` is the next index of `ordered` to read.
  private readonly ordered: QueryCandidate[] = [];
  private readonly orderedOffsets: number[] = [];
  private consumedCandidates = 0;
  private position = 0;
  private nextBatchSize = INITIAL_SORT_BATCH;
  private reader: WindowedRecordReader | null = null;

  /**
   * @param storage     File storage the candidates are read from (through a
   *                    windowed reader, see `appendSortedBatch`).
   * @param query       Compiled residual query evaluated against every candidate.
   * @param candidates  Snapshot of { id, offset } pairs captured at find() time.
   *                    Not mutated: the cursor sorts copies.
   * @param encoder     Document encoder used to deserialize payload bytes.
   * @param cache       Optional hot-document cache. When `null` (the default,
   *                    i.e. caching disabled on the collection) the read path
   *                    pays a single null check.
   */
  constructor(
    private readonly storage: FileStorage,
    private readonly query: CompiledQuery,
    private readonly candidates: QueryCandidate[],
    private readonly encoder: DocumentEncoder,
    private readonly cache: DocumentCache | null = null
  ) {}

  next(): Record<string, unknown> | null {
    if (this.sortFields !== null) {
      return this.nextSorted();
    }

    if (!this.started) {
      this.started = true;
      this.applyMatchAllSkipFastPath();
    }

    while (this.limitCount === null || this.returnedCount < this.limitCount) {
      if (!this.ensureNextOrdered()) {
        return null;
      }

      const index = this.position;
      this.position += 1;

      const document = this.readCandidateDocument(this.ordered[index], this.reader!, index);

      if (!evaluateCompiledQuery(this.query, document as DocumentRecord)) {
        continue;
      }

      if (this.skippedMatches < this.skipCount) {
        this.skippedMatches += 1;
        continue;
      }

      this.returnedCount += 1;
      return document;
    }

    return null;
  }

  toArray(): Record<string, unknown>[] {
    const documents: Record<string, unknown>[] = [];

    for (let document = this.next(); document !== null; document = this.next()) {
      documents.push(document);
    }

    return documents;
  }

  /**
   * Counts matching documents without consuming or advancing the cursor.
   * Ignores `skip` and `limit` — returns the total result set size.
   *
   * Fast path: when the residual query is empty (match-all), returns
   * `candidates.length` with no document reads.
   *
   * Otherwise every candidate is read once, in file order, through bounded
   * windows (see `forEachCandidateInFileOrder`).
   */
  count(): number {
    if (isMatchAll(this.query)) {
      return this.candidates.length;
    }

    let total = 0;

    this.forEachCandidateInFileOrder((document) => {
      if (evaluateCompiledQuery(this.query, document as DocumentRecord)) {
        total += 1;
      }
    });

    return total;
  }

  sort(spec: Record<string, SortDirection>): Cursor {
    this.sortFields = parseSortSpec(spec);
    return this;
  }

  limit(count: number): Cursor {
    assertPositiveIntegerOrZero(count, "limit");
    this.limitCount = count;
    return this;
  }

  skip(count: number): Cursor {
    assertPositiveIntegerOrZero(count, "skip");
    this.skipCount = count;
    return this;
  }

  /**
   * Drops skipped candidates without reading, decoding or sorting them, when
   * possible.
   *
   * Applies only to the unsorted path (sorting always reads every matching
   * candidate up front regardless of skip — see `nextSorted`). When the
   * residual query is match-all, every candidate counts toward `skip`
   * unconditionally, so which ones get skipped never depends on their
   * content — the same reasoning `count()`'s match-all fast path relies on.
   * The first `skipCount` candidates **of the snapshot** are dropped (O(1)):
   * page `k` of `find().skip(k * n).limit(n)` is a slice of the snapshot, so
   * consecutive pages neither overlap nor miss documents as long as nothing is
   * written between them.
   *
   * A non-match-all query can't take this shortcut: `skip` counts *matching*
   * documents, so whether a given candidate counts toward it depends on
   * evaluating the query against it first.
   *
   * Runs once, before the first read.
   */
  private applyMatchAllSkipFastPath(): void {
    if (this.skipCount > 0 && isMatchAll(this.query)) {
      this.consumedCandidates = Math.min(this.skipCount, this.candidates.length);
      this.skippedMatches = this.skipCount;
    }
  }

  /**
   * Makes sure `ordered[position]` exists, sorting the next batch of the
   * snapshot when needed: everything that remains when no `limit` is set,
   * otherwise a batch twice the size of the previous one. Returns `false`
   * once every candidate has been read.
   */
  private ensureNextOrdered(): boolean {
    if (this.position < this.ordered.length) {
      return true;
    }

    const remaining = this.candidates.length - this.consumedCandidates;

    if (remaining <= 0) {
      return false;
    }

    if (this.limitCount === null) {
      this.appendSortedBatch(remaining);
      return true;
    }

    let size = this.nextBatchSize;
    this.nextBatchSize *= 2;

    // Match-all: every candidate read is returned, so never sort past what
    // the limit still needs. Each page of `find().skip(k).limit(n)` is then
    // exactly the snapshot slice [k, k + n), whatever the batch boundaries.
    // (A filtered query keeps limit-independent batches, so its reading order
    // is the same in every cursor and skip/limit pages stay consistent.)
    if (isMatchAll(this.query)) {
      size = Math.min(size, Math.max(1, this.limitCount - this.returnedCount));
    }

    this.appendSortedBatch(size);
    return true;
  }

  /**
   * Sorts the next `size` not-yet-consumed candidates of the snapshot by
   * offset and appends them to the reading order (and the reader's offsets).
   */
  private appendSortedBatch(size: number): void {
    const end = Math.min(this.consumedCandidates + size, this.candidates.length);
    const batch = sortCandidatesByOffset(this.candidates.slice(this.consumedCandidates, end));
    this.consumedCandidates = end;

    for (const candidate of batch) {
      this.ordered.push(candidate);
      this.orderedOffsets.push(candidate.offset);
    }

    if (this.reader === null) {
      this.reader = this.storage.createRecordReader(this.orderedOffsets);
    }
  }

  /**
   * Sorted path for next(): builds and sorts the full result set on the first
   * call, then yields one document per subsequent call.
   *
   * Sorting requires reading all matching candidates before returning the first
   * result — this is inherent to any sort that lacks a pre-sorted index.
   */
  private nextSorted(): Record<string, unknown> | null {
    if (this.sortedBuffer === null) {
      this.sortedBuffer = this.collectAllMatching();
      this.sortedBuffer.sort((a, b) => compareDocuments(a, b, this.sortFields!));
      this.sortedIndex = 0;
    }

    while (this.sortedIndex < this.sortedBuffer.length) {
      if (this.limitCount !== null && this.returnedCount >= this.limitCount) {
        return null;
      }

      const document = this.sortedBuffer[this.sortedIndex];
      this.sortedIndex += 1;

      if (this.skippedMatches < this.skipCount) {
        this.skippedMatches += 1;
        continue;
      }

      this.returnedCount += 1;
      return document;
    }

    return null;
  }

  /**
   * Reads all candidates and filters them through the residual query. Used
   * exclusively by the sorted path — sorting always needs every matching
   * candidate up front regardless of `limit`.
   */
  private collectAllMatching(): Record<string, unknown>[] {
    const results: Record<string, unknown>[] = [];

    this.forEachCandidateInFileOrder((document) => {
      if (evaluateCompiledQuery(this.query, document as DocumentRecord)) {
        results.push(document);
      }
    });

    return results;
  }

  /**
   * Reads every candidate of the snapshot once, sorted by offset, through a
   * reader of its own (independent of the unsorted path's progress), and
   * passes each decoded document to `visit`.
   */
  private forEachCandidateInFileOrder(visit: (document: Record<string, unknown>) => void): void {
    const sorted = sortCandidatesByOffset(this.candidates);
    const reader = this.storage.createRecordReader(sorted.map((candidate) => candidate.offset));

    for (let index = 0; index < sorted.length; index += 1) {
      visit(this.readCandidateDocument(sorted[index], reader, index));
    }
  }

  /**
   * Resolves a candidate to its document, honouring the cursor's offset
   * snapshot.
   *
   * When a cache is present, it is consulted first: a hit returns a clone of the
   * cached version *only if the cached offset matches this candidate's snapshot
   * offset* (otherwise the cache holds a newer version and we must read our own).
   * On a miss the record is read through the windowed reader, decoded, and
   * handed to the cache by reference. The cache then owns that object, so the
   * caller receives a clone instead — preserving the contract that query
   * results are independent, caller-owned objects.
   *
   * @param candidate The candidate to resolve.
   * @param reader    Windowed reader whose offsets contain the candidate's.
   * @param index     Position of the candidate's offset in `reader`.
   */
  private readCandidateDocument(
    candidate: QueryCandidate,
    reader: WindowedRecordReader,
    index: number
  ): Record<string, unknown> {
    if (this.cache !== null) {
      const cached = this.cache.get(candidate.id, candidate.offset);

      if (cached !== undefined) {
        return cached;
      }
    }

    const operation = reader.read(index);

    if (!operation.identifier.equals(PUT_DOCUMENT_OPERATION)) {
      throw new Error("Invalid cursor candidate: expected a put document operation.");
    }

    const document = decodePutDocumentPayload(operation.payload, this.encoder).document;

    if (this.cache !== null) {
      // The cache takes ownership of the decoded object; the caller gets a clone.
      this.cache.set(candidate.id, candidate.offset, document);
      return structuredClone(document);
    }

    return document;
  }
}

function assertPositiveIntegerOrZero(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Cursor ${name} must be a positive integer or zero.`);
  }
}

/**
 * Returns true when the compiled query is a match-all predicate
 * (i.e. `compileQuery({})` — an AND with no clauses).
 * Used by `count()` to skip document reads entirely.
 */
function isMatchAll(query: CompiledQuery): boolean {
  return query.type === "and" && query.predicates.length === 0;
}
