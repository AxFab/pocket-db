# Roadmap

Where pocket-db stands and what comes next. Design decisions live in
[docs/adr](docs/adr/README.md); index ideas are discussed in more depth in
[docs/index-roadmap.md](docs/index-roadmap.md). Each open item links to the
document that describes it.

Status keys: **done**, **next** (planned for the coming releases), **proposed**
(an ADR exists, not accepted yet), **idea** (not designed yet), **rejected**.

## Done

### V0 — append-only persistence

Collections, JSON documents, automatic `_id`, `insertOne`/`insertMany`,
find by id, full scan, CRC-protected record format, partial-crash tests.

### V1 — a small, usable database

`find`/`findOne` with queries, `limit`, `skip`, `sort` (up to 4 fields),
`updateOne`/`updateMany` with MongoDB update operators, `deleteOne`/`deleteMany`,
`replaceOne`, secondary indexes (string, number), manual `compact()`, typed API,
benchmarks against SQLite, LokiJS, lowdb and a JSON file.

### 0.1.x – 0.2.0

- Durability modes `strict` / `relaxed`.
- Unique, multikey (array) and partial indexes ([ADR 0020](docs/adr/0020-multikey-and-partial-indexes.md)).
- `distinct()`, `stats()`, `getIndexes()` / `existsIndex()`, `getCollections()` / `existsCollection()`.
- Optional hot-document cache ([ADR 0008](docs/adr/0008-optional-document-cache.md)).
- BSON and AMF3 serialization (tried for faster parsing; kept as options).
- Streaming replay with a bounded window ([ADR 0017](docs/adr/0017-streaming-replay-buffer.md)).
- Torn-tail recovery on open ([ADR 0019](docs/adr/0019-torn-tail-recovery-on-open.md)).
- `pid:hostname` lock with stale-lock detection ([ADR 0010](docs/adr/0010-single-process-file-lock.md)).

### 0.2.1 — large databases (3GB+)

- Reads of 2GiB or more no longer throw (`readExact` chunked per syscall).
- Every multi-record read goes through bounded, growing windows in file order;
  `maxReadBytes` open option ([ADR 0021](docs/adr/0021-bounded-windowed-reads.md),
  superseding ADR 0016 and 0018).
- Index contents built in one pass at the end of replay; replay decodes no
  document ([ADR 0021](docs/adr/0021-bounded-windowed-reads.md), decision 3).
- Native CRC-32 (`zlib.crc32`) when available.
- `_id` ranges and `sort({ _id })` served by a sorted view of the primary
  index; keyset pagination `find({ _id: { $gt: last } }).sort({ _id: 1 }).limit(n)`
  ([ADR 0022](docs/adr/0022-id-ordered-view-and-id-pagination.md)).
- Unsorted `find()` order documented as unspecified.
- `db.verify()` and the `verify` open option: decode every live document and
  report (or fail `open()` on) invalid ones, the check replay no longer does
  for unindexed collections ([ADR 0024](docs/adr/0024-document-verification.md)).

### 0.3.0 — encryption, backup and batch recovery

- Optional at-rest encryption, `encryptionKey` open option: AES-256-GCM per
  record payload, offset-bound, key rotation through `cloneToFile()`
  ([ADR 0025](docs/adr/0025-per-record-encryption-at-rest.md)).
- `db.cloneToFile()`: compacted copy to a new file, for backups and exports
  ([ADR 0014](docs/adr/0014-clone-to-new-file.md)).
- Unfinished batches are removed from the log at `open()`, so later writes are no
  longer lost ([ADR 0026](docs/adr/0026-uncommitted-batch-recovery.md)).
- `compact()` no longer breaks a database whose index was recreated with a different
  definition.
- Continuous integration on GitHub Actions (Node 18 to 26, Linux and Windows).

### Unreleased — dot notation

- Dot notation in queries, updates, `sort()`, `distinct()` and indexes
  ([ADR 0027](docs/adr/0027-dot-notation.md)).
- `$inc`, `$mul`, `$min`, `$max`, `$push` and `$addToSet` create a missing field.

## Next (V2) — performance and robustness

Roughly in priority order.

1. **Consistent string ordering.** The query evaluator compares strings with
   `localeCompare`, `sort()` with code-unit order (`<`). Range queries and
   sorts on the same strings can disagree, and the `_id` range planner must
   restrict itself to lowercase hex operands because of it. Pick one order
   (code-unit, the one indexes can use) and apply it everywhere; this is a
   behaviour change for non-ASCII and mixed-case range queries.
   *Source: [ADR 0022](docs/adr/0022-id-ordered-view-and-id-pagination.md), Consequences.*
2. **Index memory footprint.** Measured on geo.pdb: 1.3GB of heap for 828K
   documents with 5 indexes (~1.6KB per document). Leads: per-index memory in
   `stats()`, interning repeated key strings, sharing keys between `values` and
   `keysById`, a lighter structure than `Map<key, Map<id, candidate>>` for
   single-document buckets. *Source: genealogy bug report (Nov 2026), §4.4.*
3. **Index-provided order for `sort()` on number-indexed fields** — proposed.
   `sort({ field }).limit(k)` would read about `k` documents instead of every
   candidate, with results identical to the eager sort.
   *[ADR 0023](docs/adr/0023-index-provided-sort-order.md).*
4. **Persisted index snapshots.** Removes the decode of every live document of
   indexed collections at `open()` (7.3s of the 11s open on the 1.1GB
   benchmark file). *Source: [ADR 0003](docs/adr/0003-replay-based-startup.md).*
5. **Cheaper replay.** What remains of the replay pass is I/O and the copy of
   every payload by `readOperationFromBuffer` (identity decoding needs only the
   first 16 bytes). *Source: [ADR 0021](docs/adr/0021-bounded-windowed-reads.md), Measurements.*
6. **Sorted `_id` view tuning**, driven by benchmarks and real use: a single
   filtering pass for batch deletes (`deleteMany`) instead of one `splice` per
   document, or tombstones; a chunked copy-on-write structure if clones after
   writes show up in profiles. *Source: [ADR 0022](docs/adr/0022-id-ordered-view-and-id-pagination.md).*
7. **`$or` / `$nor` index support** (union of per-branch candidates) and
   **index intersection** for multi-field `$and`.
   *Source: [ADR 0006](docs/adr/0006-secondary-indexing-strategy.md).*
8. **Cache-aware read windows**: plan windows over the candidates missing from
   the document cache only. *Source: [cache.md](docs/cache.md).*
9. **Automatic / background compaction.**
    *Source: [ADR 0009](docs/adr/0009-in-place-forward-pass-compaction.md), [compact.md](docs/compact.md).*
10. **Cursor tracking during `compact()`**: today callers must make sure no
    cursor is alive when compaction runs. *Source: [compact.md](docs/compact.md).*
11. **Mid-log corruption policy and repair mode** (a CRC mismatch on a record
    that is not the last one still fails `open()`).
    *Source: [storage.md](docs/storage.md), [ADR 0019](docs/adr/0019-torn-tail-recovery-on-open.md).*
12. **Lock: PID reuse.** A lock left by a crashed process is reclaimed when its
    PID is dead on the same host, but stays blocking if the PID has been reused
    by another live process. Recording the process start time (or boot id) in
    the lock would tell the two apart. *Source: genealogy bug report (Nov 2026), §3;
    [ADR 0010](docs/adr/0010-single-process-file-lock.md).*
13. **Error codes.** Errors thrown by pocket-db only have a message. A caller that
    must react to one of them (ask for a key, report a lock) has to match its text,
    which breaks as soon as the message is reworded: pocket-desk and pocket-shell do
    this today for encrypted files. Add a stable, documented `code` property, as
    Node.js errors have, starting with `open()`: key required, wrong key, raw key or
    passphrase expected, key given for a plain file, file locked.
    *Source: encrypted file support in pocket-desk and pocket-shell (Dec 2026).*

## Proposed ADRs (not implemented)

| ADR | Subject |
|---|---|
| [0014](docs/adr/0014-clone-to-new-file.md) | `compact({ backup })`: in-place compaction that also writes a backup copy in the same pass (`cloneToFile()` itself is implemented) |
| [0015](docs/adr/0015-lockfree-readonly-sessions.md) | Lock-free readonly sessions next to a single writer (sidecar generation counter); only the single-read `readOperationAtOffset` is implemented |
| [0023](docs/adr/0023-index-provided-sort-order.md) | Serve `sort()` on a number-indexed field from the index order |

## V3 — advanced features

- Compound indexes, including compound `unique`
  ([index-roadmap](docs/index-roadmap.md), Tier 2).
- Projection / covering-fields cache for residual filtering
  ([index-roadmap](docs/index-roadmap.md), Tier 2).
- Lightweight transactions.
- Compression.
- Multi-process access beyond readonly sessions (see ADR 0015 first).
- Optional native engine.

## Ideas (not designed)

- `hideIndex(name)` (keep an index maintained but ignored by the planner, to
  test dropping it).
- Write batching / group commit for `relaxed` durability.
- TTL indexes; spatial (KD-tree) index for multi-range queries
  ([index-roadmap](docs/index-roadmap.md), Tier 3).

## Rejected

- **Reading through `mmap` / the OS page cache directly**: needs a native
  addon or an experimental API, and does not bound decode memory; bounded
  windows solve the measured problem ([ADR 0017](docs/adr/0017-streaming-replay-buffer.md),
  [ADR 0021](docs/adr/0021-bounded-windowed-reads.md)).
- **Proprietary `after: _id` cursor option**: the MongoDB keyset idiom covers it
  ([ADR 0022](docs/adr/0022-id-ordered-view-and-id-pagination.md)).
- **Debug logging of reads above 64MB** (genealogy bug report, §4.3): no read
  is sized by the data anymore, except a single record larger than
  `maxReadBytes`.
- Wildcard, hashed and text indexes, clustered collections
  ([index-roadmap](docs/index-roadmap.md), "Considered and not recommended").

## MongoDB reference

- [Update operators](https://www.mongodb.com/docs/manual/reference/mql/update/#std-label-update-operators)
- [`cursor.sort()`](https://www.mongodb.com/docs/manual/reference/method/cursor.sort/)
- [Query predicates](https://www.mongodb.com/docs/manual/reference/mql/query-predicates/)
