# ADR 0021: Every Multi-Record Read Goes Through Bounded, Growing Windows in File Order; Index Backfill Is Deferred to One Pass at the End of Replay

## Status

Accepted and implemented (V1.2, 0.2.1). Supersedes [ADR 0016](0016-bounded-candidate-range-read.md)
and [ADR 0018](0018-lazy-bulk-read-by-limit.md). Amends
[ADR 0003](0003-replay-based-startup.md) (when index contents are built during
replay) and [ADR 0017](0017-streaming-replay-buffer.md) (the replay window size
becomes the public `maxReadBytes` option).

## Context

[ADR 0016](0016-bounded-candidate-range-read.md) replaced the whole-file bulk
read with a read of the candidates' own span (lowest offset to the end of the
highest record), and called it a strict improvement. It explicitly flagged the
case where it helps least, a collection whose live records are spread across
most of the file, but treated it as an edge case. It also set aside skipping
dead gaps inside the span as a possible later refinement.

Production use on a real 3.09GB database (genealogy project, November 2026)
showed that this case is the normal state of an append-only log that receives
updates. Updates append the new version at the end of the file, and
collections written over time interleave. On that file:

- `sources` (671,287 documents) spans 3,091,281,736 bytes, 99.99% of the file.
  `find().toArray()` asked for one read of that size. Past 2GiB this threw
  `RangeError [ERR_OUT_OF_RANGE]` from `fs.readSync` (fixed separately by
  chunking `readExact`, see the 0.2.1 changelog). Below 2GiB the same path
  allocated a buffer as large as the file, then decoded documents on top of it:
  `JavaScript heap out of memory` after ~145s on a 3.9GB host.
- A selective multikey query returning 2 documents read the whole span between
  them: 40ms per lookup instead of < 0.1ms with `.limit(250)`, which happens to
  route through ADR 0018's per-record path. Density (useful bytes / bytes
  read) was never part of the decision, only the candidate count (≥ 2) and
  whether a `limit` was set.
- `open()` peaked at 3,061MB RSS for 944MB of heap. Each `idx1` replayed after
  its collection's documents calls `rebuildIndex()`, which issues one
  `readBulkRange()` over the whole collection span and decodes every document
  again, once per index. This happens even though replay has already decoded
  every `put1` document a few milliseconds earlier (`loadCollections` calls
  `decodePutDocumentPayload` on every record, including superseded ones).

[ADR 0017](0017-streaming-replay-buffer.md) had already fixed the same class of
problem for replay with a rule that turned out to be the right one: **peak
memory is O(window + largest record), never O(file size)**. This ADR applies
that rule to every other multi-record read.

ADR 0018's lazy decision (defer the bulk read while a `limit` is set, escalate
after 256 per-record reads) was a sound answer to ADR 0016's all-or-nothing
read. It becomes unnecessary once reads are windowed and start small, and its
escalation path inherits ADR 0016's unbounded read.

## Decision

### 1. One storage primitive: windowed reads over ascending offsets

`FileStorage.readBulkRange()` is removed. It is replaced by a reader over a set
of records given their start offsets in **ascending order**
(`src/storage/windowed-reader.ts`):

```ts
storage.createRecordReader(offsets: readonly number[]): WindowedRecordReader
reader.read(index: number): OperationRecord   // record at offsets[index]
```

An indexed reader rather than a generator: the cursor needs random access to
apply the `skip()` fast path and to consult the document cache before deciding
to read a record. `read()` serves the record from the current window when it
holds it whole; otherwise it plans and reads the window starting at that
record. Callers read indexes in increasing order (out-of-order access works but
re-plans windows):

- **Gap rule.** A window is extended to the next offset only if the gap
  between the end of the previous record and that offset is at most
  `MAX_READ_GAP_BYTES` (64KiB, internal constant). Reading 64KiB of unused
  bytes costs about as much as one extra syscall on an SSD, so merging below
  that is free and splitting above it saves reads.
- **Growing budget.** The first window of a call is capped at
  `INITIAL_READ_BYTES` (64KiB, internal constant). Each subsequent window may
  be twice as large as the previous cap, up to `maxReadBytes` (default 8MiB).
  A query that stops early (`findOne()`, small `limit`) pays for a small read.
  A full scan reaches 8MiB windows after 7 reads, which keeps sequential
  throughput.
- **Record ends.** A record's length is only known once its header is read.
  Records never overlap, so when the next requested record starts within the
  gap threshold (the window stopped on its budget), its start is the window
  end and bounds the last record exactly. Otherwise (end of the offsets, or a
  large gap) the end is estimated from the average distance between record
  starts in the window, and a record that ends past the estimate is read on
  its own. A single record larger than `maxReadBytes` is read whole, as in
  ADR 0017.
- **Isolated candidates.** A window containing a single record is a plain
  per-record read: exactly the bytes of that record.
- **One scratch buffer per reader.** Windows are read into a buffer reused
  from window to window (`FileStorage.readRawBytesInto`), grown geometrically
  when a window needs more room. A first version allocated a fresh buffer per
  window: V8 then ran full GCs on external-memory pressure while the heap held
  the decoded documents, and a full scan of `individuals` (290K documents,
  139 windows) took 13.6–14.6s instead of 8.2s. With the reused buffer it takes
  the same time as the former single span read. Records keep their own copies
  of `identifier`/`payload` (existing `readOperationFromBuffer` contract), so
  overwriting the scratch buffer never affects a record already returned.

Peak read memory for any caller: O(`maxReadBytes` + largest record),
independent of file size and candidate count.

### 2. Cursors read candidates in file order; result order is not guaranteed

The order of documents returned by `find()` without `sort()` is **unspecified**,
as in MongoDB. It is documented as such in `docs/query.md` and the `Cursor`
TSDoc.

The cursor sorts its candidate snapshot by offset and reads it through
`createRecordReader()`. How much it sorts, and when, depends on the path:

- **Without `limit`** (`toArray()`, unbounded iteration): every remaining
  candidate is sorted at once, on the first read. Windows are read in strictly
  ascending order, each once.
- **With `limit`**: candidates are sorted in batches that double in size (64,
  128, …), file order within a batch, snapshot order between batches. Sorting
  the whole snapshot first cost a `findOne()` 10–50ms on 240K–290K-candidate
  collections (measured on the 1.1GB benchmark file, against ~1–2ms before);
  the first batch of 64 brings it back to ~1.5ms. For a match-all query a batch
  never extends past what the limit still needs (see pagination below).
- **Match-all `skip()` fast path**: the first `skip` candidates **of the
  snapshot** are dropped without being read or sorted, O(1) as before.
  Dropping the first `skip` candidates in *file* order instead would require
  sorting them, which made `find().skip(k).limit(n)` pagination O(n²) overall.
- **`count()` and the sorted path** sort all candidates in a pass of their own,
  independent of how far `next()` has gone.

Consequences of this choice:

- No reorder buffer or LRU of windows is needed. (Snapshot order is insertion
  order, which jumps back and forth across the file once documents have been
  updated, so a window cache would thrash.)
- The sort is cheap: insertion order is mostly ascending in offset, and V8's
  `Array.prototype.sort` (TimSort) is close to linear on data made of long
  sorted runs (9ms for 290K candidates on the benchmark file).
- The cursor snapshot invariant ([ADR 0004](0004-cursor-snapshot-semantics.md))
  is unchanged: the snapshot is captured at `find()` time, only its reading
  order changes.
- **Pagination.** With a match-all query, page `k` of
  `find().skip(k * n).limit(n)` is exactly the snapshot slice `[k·n, k·n + n)`,
  so pages neither overlap nor miss documents as long as no document is
  inserted or deleted between them; updates do not move a document in the
  snapshot (insertion order of ids). With a filtered query, batches do not
  depend on `skip`/`limit`, so every cursor reads in the same order and pages
  are consistent as long as nothing is written between them; an update can
  reorder documents within a batch. `sort({ _id: 1 })`, or the planned
  `after: _id` cursor, is the robust way to paginate.
- The document cache is consulted per candidate as today. Cached candidates can
  later be removed from the offsets passed to the reader (addresses the
  "bulk read ignores the cache" limitation in `docs/cache.md`); not required by
  this ADR.

`distinct()` (through `next()`) and `refreshIndexesAfterCompaction()` use the
same file-order reads.

`SCAN_PRELOAD_THRESHOLD`, `MAX_PER_RECORD_READS_BEFORE_BULK_ESCALATION`,
`resolveBulkRange()`, `perRecordReadsSinceDeferred` and the `BulkRange` type are
removed: the growing window makes the `limit`-based decision unnecessary.

### 3. Replay decodes identities only; index contents are built in one deferred pass

`loadCollections` changes as follows:

- **`put1`**: decode only the collection id and document id (fixed positions at
  the start of the payload, before the encoded document) and update the primary
  index. The document itself is not decoded during replay. The CRC is still
  checked for every record, as today.
- **`idx1`** (and `idx1` for an index that already exists): register the
  definition and mark the collection's indexes as *pending backfill*. No read,
  no decode.
- **`dix1`, `dco1`, `del1`**: unchanged for the primary index and definitions.
  Since index contents are empty until the end of replay, there is nothing to
  remove from them.
- **End of replay**: for each collection that has at least one index, take its
  live offsets from the primary index, sort them, stream them with
  the windowed reader, decode each document **once**, and feed it to **all** of
  the collection's indexes (`IndexManager.updateDocument`).
- **Unique check after backfill**: every `unique` index is checked with
  `findDuplicate()` once the backfill is complete. On conflict, `open()` fails
  with the same error as today's replay-time check. (A conflict can only come
  from a file written outside the normal write path, since writes are checked
  before the append, [ADR 0007](0007-unique-constraint-check-before-append.md).)

Final index contents depend only on the final set of live documents and the
final set of index definitions, so building them once at the end gives the
same result as building them at each `idx1` and maintaining them afterwards.

`createIndex()` at runtime on a populated collection uses the same backfill
routine (`PocketCollection.forEachLiveDocument`: sorted live offsets, windowed
reader, one decode per document). Implemented already for `createIndex()`,
`idx1` replay (still once per `idx1` until this decision lands) and the
refresh after `compact()`.

### 4. One public option: `maxReadBytes`

`OpenOptions.maxReadBytes?: number` (default 8MiB, `DEFAULT_MAX_READ_BYTES`)
caps every read window: cursor reads, index backfill, compaction refresh, and
replay (`readOperations()` chunk size, previously the internal
`DEFAULT_REPLAY_CHUNK_BYTES`, which this option replaces). It is the knob ADR
0017 deferred until a need appeared. Memory-constrained hosts can lower it;
hosts with slow seeks (HDD, network storage) can raise it. Validation: positive
integer (checked in `FileStorage.open()`, before the file is opened). Values
below `INITIAL_READ_BYTES` are allowed: the first window is then
`min(INITIAL_READ_BYTES, maxReadBytes)`, and tiny values degrade to one read
per record, which tests use to exercise every path.

`readExact`'s per-syscall cap (`MAX_READ_CHUNK_BYTES`, 512MiB) stays an
internal constant. It guards a Node API limit, not memory, and no window read
approaches it once this ADR is implemented.

## Consequences

- **Memory is bounded by configuration, not by data layout.** Opening the
  3.09GB file no longer allocates a file-sized buffer. `find()` on a scattered
  collection holds one window at a time; only the result set itself
  (`toArray()`, eager `sort()`) grows with the data, which is inherent to those
  calls.
- **Selective queries read only their records.** Two candidates 100MB apart
  cost two record reads, not 100MB.
- **Contiguous full scans keep their throughput.** Dense candidates merge into
  8MiB windows (after the first few growing ones), the same I/O pattern as the
  current bulk read on a contiguous file. To be confirmed by benchmark (see
  test plan), not assumed.
- **`findOne()` keeps ADR 0018's gain without its constant.** The first read is
  at most 64KiB. A rare-match query under a small `limit` grows its windows
  instead of escalating to one unbounded read.
- **`open()` gets faster on non-compacted files.** Superseded `put1` versions
  are never decoded (only their collection and document ids, the first
  16 bytes of the payload, are parsed). Each live document of an indexed collection is decoded once,
  whatever the number of indexes (geo.pdb: 5 indexes, 1 decode instead of 5 or
  6). Documents of collections without indexes are not decoded at open at all.
  Replay I/O is still a full sequential pass over the log; only persisted index
  snapshots (V2) remove that.
- **A malformed document body is no longer detected at `open()`** if its
  collection has no index. The record CRC still is, so on-disk corruption is
  still caught at open. A document that passes its CRC but fails to decode
  (encoder bug) surfaces when it is first read instead. In an indexed
  collection it still fails `open()`, from the backfill. Planned mitigation
  (not implemented): an explicit verification pass that decodes the live
  documents of collections without indexes (an open option or a `verify()`
  method), reusing the same windowed backfill routine.
- **Behaviour change: result order of unsorted `find()`.** Code that relied on
  insertion order must add `sort()`. Match-all `skip()`/`limit()` pagination
  stays stable under updates (pages are snapshot slices); filtered pagination
  without `sort()` is only stable if nothing is written between pages. Robust
  pagination needs `sort({ _id: 1 })` or the planned `after: _id` cursor (next
  item after this ADR).
- **Index contents do not exist until the end of replay.** No code reads them
  during replay today; this becomes an invariant to keep (documented in
  `loadCollections`).
- **API surface:** `maxReadBytes` added to `OpenOptions`. `readBulkRange()` and
  `BulkRange` were internal; their removal is not a breaking change.

## Alternatives Considered

- **Sort the whole snapshot on the first read, whatever the `limit`** (first
  implementation). Rejected after measurement: 10–50ms of sorting before a
  `findOne()` on large collections, and O(n²) `skip()`/`limit()` pagination
  because skipped candidates had to be sorted to know which ones to skip.
- **Windows in snapshot order with a small LRU of windows** (first draft of the
  fix). Rejected: snapshot order is insertion order, which follows update
  history rather than file layout. On an updated database it jumps between the
  start and the end of the file and re-reads windows. Sorting by offset reads
  each window once and is cheap on mostly-sorted input.
- **Keep insertion order by sorting a bounded batch of candidates by offset and
  re-emitting it in original order.** Feasible with bounded memory, but only
  useful if insertion order were a contract, and it is not (decision 2).
- **Fixed 8MiB windows.** Rejected: a `findOne()` on dense candidates would read
  8MiB for one document, losing ADR 0018's ~300x gain on that case.
- **Keep ADR 0018's `limit`-based deferral on top of windows.** Rejected as
  redundant: the growing window gives the same cost profile without the
  arbitrary 256-read threshold or a separate code path.
- **Second full sequential pass over the log for index backfill** (re-run
  `readOperations()` and keep `put1` records whose offset is live). Simpler,
  but on a non-compacted file it re-reads all dead data. Sorted live offsets
  with the 64KiB gap rule read the same bytes as a sequential pass when the file
  is dense, and skip dead regions when it is not.
- **Pre-pass collecting `idx1`/`dix1` definitions, then a single replay that
  feeds indexes directly.** Rejected: knowing the definitions in advance
  requires either a header-only walk of the whole file (one small `readSync` per
  record, millions of syscalls) or a full extra read.
- **Persisted index snapshots** ([ADR 0003](0003-replay-based-startup.md), V2).
  Still the long-term answer for `open()` time, but much larger in scope
  (format, invalidation, crash consistency). This ADR removes the memory
  failure and most of the decode cost without changing the file format.
- **`mmap`.** Same reasons as in ADR 0017: needs a native addon or an
  experimental API, and does not bound decode memory.

## Measurements (0.2.1 implementation)

Benchmark file `benchmarks/genealogy.pdb` (1.1GB, 1.16M documents in 5
collections), with string indexes on `uuid` created after the documents in
`individuals`, `families` and `sources` (so each is rebuilt at every `open()`,
as in the genealogy project). Linux VM with 3.9GB RAM, Node 22. One process per
measurement, peak RSS from `/usr/bin/time -v`. 0.2.0 + `readExact` hotfix
versus this implementation:

| Case | Before | After |
|---|---|---|
| `open()` (3 index rebuilds at replay) | 28s, peak RSS 1.96GB | 26–28s, peak RSS 0.88–0.96GB |
| `$in` on 20 scattered `uuid` values (individuals / families / sources) | 695ms / 1,333ms / 528ms | 1.8ms / 0.7ms / 0.3ms |
| Unindexed `findOne()`, match on first candidate | 0.2–1.9ms | 0.3–1.6ms |
| `individuals.find().toArray()` (290K docs, span = whole file) | 7.7–8.9s, peak RSS 3.0GB | 7.9–10.5s, peak RSS 2.0GB |
| `sources.find().toArray()` (593K docs) | 4.0s, peak RSS 2.06GB | 1.8s, peak RSS 0.99GB |

With decisions 1, 2 and 4 alone, `open()` time was unchanged (24–28s): it was
dominated by decoding every `put1` during replay and again for each rebuilt
index. Full-scan times vary by ±20% between runs on this host for both
versions (GC with a heap close to the RAM limit).

Decision 3, measured on the same file and host (`open()` with the 3 indexes):

| Step | Windows only | + single backfill | + native CRC-32 |
|---|---|---|---|
| Replay pass | 8.8s (est.) | 8.8s | 4.0s |
| Index contents | ~15s (3 rebuilds) | 10.3s (1 pass) | 7.3s |
| `open()` total | 24s | 19s | 10.6–11.2s |
| Peak RSS | 0.88–0.91GB | 0.89–0.90GB | 0.93GB |

The replay pass was mostly CRC-32 in JS (464ms per 64MB on this host, ~8s for
the file). `crc32()` now uses `zlib.crc32` when the runtime has it (Node
20.15 / 22.2 and later; 11ms per 64MB, same values) and keeps the JS loop as a
fallback for Node 18. What remains is I/O, the copy of every payload by
`readOperationFromBuffer` during replay, and the JSON decode of the 1.1M live
documents of indexed collections, which only persisted index snapshots (V2)
remove.

## Test and Benchmark Plan

Tests (`node:test`, alongside the existing suites):

1. **Low density:** 200,000 documents `{ k: i % 50000 }`, index on `k`,
   `find({ k: 7 })` returns 4 scattered documents. With an instrumented
   storage counting bytes read, total bytes read ≈ 4 records, not the span.
2. **Interleaved full scan:** two collections inserted alternately;
   `A.find().toArray()` never requests a read larger than `maxReadBytes` (plus
   one record), checked through the same instrumentation.
3. **Updated documents:** results of an unsorted `find()` are the same set as
   before the change, and each window is read once (no re-reads).
4. **Growing window:** `findOne()` on dense candidates reads at most
   `INITIAL_READ_BYTES` (plus one record).
5. **Deferred backfill:** `idx1` after the documents, `idx1` before them,
   `dix1` then re-`idx1` with another type, partial index, dropped collection:
   index contents after `open()` equal those of an index created on a fresh
   database with the same data (extend `tests/index-equivalence.test.ts`).
6. **Unique conflict at open:** a file with duplicates under a `unique` index
   (written through `FileStorage` directly) fails `open()` with the same error
   as today.
7. **`maxReadBytes` validation** and effect (a small value still returns
   correct results).
8. `count()`, `sort()`, `distinct()`, `compact()` refresh: same correctness and
   the same read-size bound.

Benchmarks (`benchmarks/large-scale.ts`, against the 1.1GB and 1.9GB files and
the 2026-11-07 baseline in `benchmarks/results.json`):

- `open()` time and peak RSS, including a file whose indexes were created after
  the documents.
- Full scan of a contiguous collection (non-regression) and of a scattered one.
- Selective indexed query with scattered candidates.
- `findOne()` on an unindexed, high-match field (ADR 0018's case, must stay
  ~1ms).
- A > 2GiB file (sparse or synthetic) to keep the `readExact` regression covered.
