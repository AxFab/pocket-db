# Storage Semantics

Pocket DB uses a single append-only file. Opening a database validates the
12-byte file header, then replays all operation records sequentially to rebuild
the in-memory state: collection registry, primary indexes, and secondary index
definitions.

## Replay

Replay starts at byte offset 12, immediately after the file header.

The replay rules are:

- `ncl1` registers a collection and initialises its primary index.
- `dco1` removes the collection from the registry and clears its primary index.
- `idx1` registers a secondary index definition and rebuilds its contents from
  documents already loaded into the primary index at that point in the log.
- `dix1` removes the secondary index from the collection's index manager.
- `put1` records or replaces the file offset for a document id in the primary
  index. Later records for the same id overwrite earlier ones; replay always
  keeps the last seen offset.
- `del1` removes a document id from the primary index and from all secondary
  indexes.
- `txnb` starts staging subsequent operations instead of applying them.
- `txnc` applies all staged operations at once and clears the staging buffer.
- `hol0` is silently skipped; it has no effect on state.

If the log ends after `txnb` without a `txnc`, the staged operations are
discarded and the file is truncated back to the `txnb`, so that later writes are
not staged with them (see Corruption Policy below). This gives batch operations atomic replay semantics after a
crash: either all operations in a batch are visible or none are.

Replay fails hard if:
- a document or index operation references an unknown collection id;
- a CRC32 checksum does not match on a record that is *not* the last one in
  the file;
- a `txnc` appears with no preceding `txnb`.

The one exception is the trailing record: an incomplete or CRC-invalid record
at the true end of the file is recovered automatically rather than failing —
see Corruption Policy below.

Replay reads the log through a bounded sliding window (`FileStorage.readOperations()`,
default 8MiB), not by loading the whole file into memory at once — peak memory
during `open()`/`stats()`/`compact()` is a small multiple of the window size,
not the file size. See [ADR 0017](adr/0017-streaming-replay-buffer.md).

## Write Path

All writes go through `FileStorage.appendOperation(identifier, payload)`:

1. The current write offset is read from the in-memory `currentOffset` counter,
   which is initialised from `fstatSync` when the file is opened and maintained
   internally thereafter — no `stat` call per write.
2. The record is encoded as `[identifier][length][payload][crc32]`.
3. The record is written atomically via a retry loop over `writeSync`.
4. `currentOffset` advances by the record's byte length.
5. The write offset (before the advance) is returned as the record's file
   offset.

Single-record operations (`insertOne`, `replaceOne`, `updateOne`, `deleteOne`,
`drop`, `dropIndex`, `createIndex`) write one record and update the in-memory
state immediately.

Batch operations (`insertMany`, `updateMany`, `deleteMany`) write a `txnb`
record, then all individual records, then a `txnc` record, and only then update
the in-memory state. If the process crashes between `txnb` and `txnc`, the
partial batch is invisible on the next open, which also removes it from the
file. If an append throws in between (disk full, a value the encoder rejects such
as a `BigInt` in JSON), the file is truncated back to the `txnb` and the error is
rethrown: the batch has no effect, and later writes are safe.

## Document Storage

Documents are stored using one of three serialization formats, selected per
file: JSON (`JSON.stringify` output, UTF-8), BSON (Binary JSON), or AMF3
(Action Message Format 3). There is no partial-field encoding or delta
compression regardless of format: every `put1` record contains the full
document, including the `_id` field. Updates produce a new `put1` record for
the updated document; the previous version becomes a dead record.

The document serialization format is recorded in the file header (`j` = JSON,
`b` = BSON, `a` = AMF3, currently all version `0`) and chosen via the
`serialization` option on `pocketDb()` when a **new** file is created; opening
an existing file always uses the format already recorded in its header. All
records in a given file use the same format — formats are never mixed.

## Corruption Policy

**Torn-tail recovery (implemented).** A crash mid-`appendOperation` leaves the
last record in the file incomplete — too few bytes for even its header, a
declared length that runs past the end of the file, or (with `durability:
"relaxed"`) a full-length record whose bytes were never fully flushed before a
power loss, so its CRC32 check fails. `FileStorage.readOperations()` detects
all three cases *only when nothing valid follows the bad record* — i.e. it is
genuinely the last thing in the file — and treats them as a torn write rather
than an error: the file is truncated back to the last valid record (via
`FileStorage.truncateTo()`) and replay continues as if that had always been
the end of the log. This happens automatically on the very first replay pass
after `open()`; `stats()`/`compact()` never see a torn tail, since `open()`
already cleaned it up.

`Database.recovered` is `true` after such a recovery, `false` on a clean open
(including every open after the one that performed the recovery), so callers
can log or surface it. `open()` itself also emits a `console.warn` naming the
file and the number of bytes discarded. See
[ADR 0019](adr/0019-torn-tail-recovery-on-open.md).

**Uncommitted batches (implemented).** A crash during `insertMany`,
`updateMany` or `deleteMany` leaves a `txnb` without its `txnc`. `open()`
truncates the file back to the `txnb`, with the same `Database.recovered` and
warning as above. In files written by 0.2.1 or earlier, later writes may follow
the abandoned batch. `open()` then applies them from the first record that cannot
belong to the batch (another kind of record, another collection, or a document
already in the batch), skips the ones before it, and logs a warning until
`compact()` is run. Later writes that look like the batch (for example `insertOne`
into the same collection right after a crashed `insertMany`) cannot be told apart
from it and are discarded with it. See
[ADR 0026](adr/0026-uncommitted-batch-recovery.md).

**Mid-log corruption (not implemented).** A CRC32 mismatch on a record that is
*not* the last one in the file — a bad sector, a manually edited byte, bit rot
— is a different, harder problem: silently discarding it could drop or
misplace live data in ways a trailing-record truncation cannot, since records
after it may still reference state it established. This still fails hard
(`open()`/`stats()`/`compact()` throw) rather than attempting a repair. A
configurable `corruption: "warn" | "fail" | "repair"` policy for this broader
case, and a general-purpose repair mode, remain unimplemented and are tracked
as future work.

## Durability

`OpenOptions` exposes a `durability` option:

```ts
pocketDb(path, { durability: "relaxed" | "strict" })
```

- `relaxed` (default): write to the file descriptor without forcing an fsync
  after every operation. Data may be lost if the OS crashes before flushing its
  buffers.
- `strict`: call `fsyncSync` after every `appendOperation`, guaranteeing the
  kernel has flushed the record to durable storage before the call returns.
  One extra syscall per write.

`relaxed` does not call `fsync` and therefore should not be relied on for full
crash durability against an OS-level crash (a process crash is unaffected
either way, since already-written bytes are in the OS page cache). Both modes
provide atomic replay semantics for batches: uncommitted `txnb`/`txnc` records
are discarded on reopen regardless of durability mode.

## Compaction

Compaction rewrites the live portion of the file in a single forward pass and
truncates dead space. See [compact.md](compact.md) for the full algorithm.

A note on timing: cursors capture a `{ id, offset }` snapshot when `find()` is
called. Compaction moves records to lower file offsets without invalidating
in-memory primary index entries, which are updated during the pass. However,
open cursors still hold the old offsets from before compaction started. Callers
must ensure no cursors are alive when compaction runs. See
[compact.md](compact.md) for the planned cursor-tracking mechanism.

## Indexes

Secondary indexes are in-memory only. Their definitions (`idx1` records) are
persisted in the log, but their contents are rebuilt from documents at every
open. For large databases with many secondary indexes, startup time grows
proportionally to the number of live documents of indexed collections.

During replay, `put1` records only update the primary index (the document body
is not decoded) and `idx1` records only register the index definition. Once
the whole log has been replayed, each collection that has indexes reads its
live documents once, in file order through bounded windows (at most
`maxReadBytes`), decodes each document once and adds it to all its indexes;
`unique` indexes are then checked for duplicates (a conflict fails `open()`).
See [ADR 0021](adr/0021-bounded-windowed-reads.md). Consequence: a document
body that fails to decode is detected at `open()` only in an indexed
collection; the record CRC is always checked. The `verify` open option
restores a full check at `open()`, and `db.verify()` checks on demand (see
[ADR 0024](adr/0024-document-verification.md)).

Persisted index snapshots that allow skipping the rebuild on open are planned
for V2.

See [indexes.md](indexes.md) for the full description of the index model and
query planner.

## Concurrency

Pocket DB is designed as a single-process embedded database.

`open()` acquires a `.lock` file next to the database (created with the
exclusive `wx` flag, containing `pid:hostname` of the writer) before opening
storage, and releases it in `close()` — including when `open()` itself fails
partway through, so a bad open never leaves the file permanently locked. Locks
written by earlier versions contain only the PID (legacy format) and are still
understood. The lock paths held by the current process are also tracked in a
module-level in-memory registry (`Set` of `path.resolve()`d lock paths), added
on acquisition and removed on release.

If the lock file already exists, Pocket DB decides whether it is stale
(a stale lock is removed and acquisition retried, bounded to a few attempts
before throwing):

| Lock content | Condition | Result |
|---|---|---|
| legacy (PID only) | PID not alive | reclaim |
| legacy (PID only) | PID alive, including our own PID | blocked (no hostname to decide) |
| `pid:hostname` | hostname differs from ours | blocked (the PID belongs to another namespace) |
| `pid:hostname` | same hostname, other PID, alive | blocked |
| `pid:hostname` | same hostname, other PID, dead | reclaim |
| `pid:hostname` | same hostname, our PID, path in registry | blocked (double open in this process) |
| `pid:hostname` | same hostname, our PID, path not in registry | reclaim (previous incarnation of this process, e.g. a restarted container reusing PID 1) |

Liveness is checked with `process.kill(pid, 0)`. Content that cannot be parsed
(empty, non-numeric PID) is treated as stale. A blocked `open()` throws
immediately, naming the lock path and the holding PID and hostname.

Limitations: each `worker_threads` worker has its own registry (a worker may
wrongly reclaim another worker's lock); two containers with the same fixed
hostname, PID and a shared volume would reclaim each other's lock; and a lock
that survives (for example after a container is recreated with a new hostname
on a persistent volume) must be deleted manually — there is no TTL, heartbeat
or `force` option. See [ADR 0010](adr/0010-single-process-file-lock.md).

This prevents two processes from opening the same file concurrently, but
Pocket DB still supports only one writer at a time — there is no multi-process
write coordination beyond the exclusivity of the lock itself.

Within one process, all writes are synchronous and serialised. There is no write
queue or async I/O.
