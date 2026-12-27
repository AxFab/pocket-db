# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

See [ROADMAP.md](ROADMAP.md) for planned features.

## [0.4.0] — 2026-12-27

### Added

- **Dot notation**, in queries, updates, `sort()`, `distinct()`, `createIndex()` and
  partial filters: `find({ "address.city": "Paris" })`,
  `updateOne(id, { $set: { "address.city": "Lyon" } })`. A path also reads an array by
  position (`"items.0.price"`) or searches its objects (`"items.price"`). Updates create
  the missing parent objects. The rules are in [docs/query.md](docs/query.md#nested-fields-dot-notation),
  the design in [ADR 0027](docs/adr/0027-dot-notation.md). No change to the file format.

### Changed

- **A dotted name is now a path.** It used to be the name of a top-level key. A document
  that already has a key literally named `"a.b"` keeps using it, for reads and updates.
  Otherwise `$set: { "a.b": 1 }` writes `{ a: { b: 1 } }`: check your code if it reads
  `document["a.b"]`.
- **An existing index on a dotted name fills up on the next open.** If it is `unique` and
  the file already holds duplicates, the database opens with a warning that gives the ids.
- **An unknown operator at the top level of a query throws.** `{ $not: … }` or a misspelled
  `$orr` was taken for a field name and matched nothing. A field whose name starts with `$`
  can no longer be queried at the top level.
- **`$inc`, `$mul`, `$min`, `$max`, `$push` and `$addToSet` create a missing field**, as
  MongoDB does (`$mul` creates it with `0`). They used to throw, and one document without
  the field was enough to reject a whole `updateMany()`. If your code relied on that error
  to detect a missing field, test the field with `$exists` instead. A `null` field and a
  value of another type still throw.

### Fixed

- **A number index no longer hides results on array fields.** With an index,
  `{ scores: { $gt: 4, $lt: 6 } }` missed `[3, 8]`, which matches without one (3 is below 6
  and 8 is above 4). Affected: conditions with several operators on an array, since 0.2.0.
- **The "Quick start" example of the README runs.** It used `$inc` on a missing field and
  stopped with an error. A test now runs the README examples.
- The NeDB migration guide said that operators carry over unchanged. It now lists the real
  differences: top-level `$not`, `$ne` / `$nin` and `$regex` on arrays, object equality.

## [0.3.1] — 2026-12-26

**Do not use 0.3.0 from npm: it contains the compiled code of 0.2.1.** 0.3.1 is the
first npm release with the changes listed under 0.3.0 below.

- **If you passed `encryptionKey` with 0.3.0, your file is not encrypted.** The option
  was ignored and the data was written in clear. Open the file **without** a key in
  0.3.1, write an encrypted copy with `cloneToFile(path, { encryptionKey })`, then
  delete the original file and its copies.
- **Back up your `.pdb` files before the first `open()` with 0.3.1**, even when you come
  from 0.3.0. The backup note of 0.3.0 below applies to this version.

### Fixed

- **The npm package contains the current code again.** 0.3.0 was published without a
  new build, because npm skips the `prepack` hook when `ignore-scripts` is `true`.

### Added

- `npm run release` runs lint, tests and a clean build, checks the packed files against
  the sources, then publishes. It does not rely on npm hooks. A plain `npm publish` now
  fails (`"private": true` in the repository, removed from the published package).
- `npm run check:dist` fails when `dist/` does not match `src/`. It also runs in CI.

## [0.3.0] — 2026-12-26

**Back up your database files before upgrading from 0.2.1 or earlier.** Close the
database and copy the `.pdb` file **before the first `open()` with 0.3.0**.

- **Why:** if a batch (`insertMany`, `updateMany`, `deleteMany`) was interrupted by a
  crash or an error in an earlier version, later writes may still be in the file but no
  longer visible. The first `open()` recovers the ones it can identify and may
  permanently remove the others (see *Fixed*).
- **How:** use a plain file copy. `cloneToFile()` is not a substitute here, because it
  needs the database to be opened first. See [Upgrading](README.md#upgrading).
- **Compatibility:** the format of unencrypted files is unchanged, so 0.2.1 can still
  open them. Encrypted files need 0.3.0 or later.

### Added

- **Optional at-rest encryption ([ADR 0025](docs/adr/0025-per-record-encryption-at-rest.md)).**
 `pocketDb(path, { encryptionKey })` seals every record payload with
  AES-256-GCM (`node:crypto`, no dependency): random 96-bit nonce per record, the
  record identifier and offset authenticated as AAD, CRC32 still over the stored bytes
  so torn-tail recovery works without the key. The key is a passphrase (scrypt
  N=2^17, r=8, p=1) or a raw 32-byte key (HKDF-SHA256), with a random salt and a key
  check in the critical `ENC1` extension of a new **extensible file header** (format
  major 1: `dataStart` + header extensions, uppercase identifier = critical, lowercase
  = ancillary and skipped when unknown). Plain files keep the 12-byte version 0 header,
  and older versions refuse encrypted files. `compact()` re-seals moved records;
  `cloneToFile(path, { encryptionKey })` encrypts, decrypts (`null`) or rotates the
  key. `Database.encrypted` reports the mode. Plain files are unchanged. New
  benchmark: `npm run bench:encryption --workspace benchmarks`, and a
  `pocket-db (relaxed-json-enc)` adapter in the cross-engine suite.

- **`db.cloneToFile(path, { overwrite? })`: compacted copy to a new file** (backup,
  export). Writes every record a `compact()` would keep, in log order, to a temporary
  file next to `path`, fsyncs it once, then renames it into place; the source file,
  its offsets and indexes are never touched, so it is safe with open cursors. Refuses
  an existing destination unless `overwrite: true`, and always refuses the source file
  itself (path, symlink or hard link) and a file opened by pocket-db. Returns
  `{ path, sizeOnDisk, operationCount }`. See
  [ADR 0014](docs/adr/0014-clone-to-new-file.md). New benchmark: `npm run bench:clone
  --workspace benchmarks`; `npm run bench:large -- --clone` times it on large files.

- **Continuous integration on GitHub Actions** (`.github/workflows/ci.yml`): every push
  and pull request to `develop` or `main` runs `npm run lint`, `npm test` on Node 18,
  20, 22, 24 and 26 (Linux) plus Node 26 on Windows, and `npm run build` followed by a smoke
  check that the ESM and CJS entry points load. Benchmarks are not run in CI.

### Changed

- **Single-record reads use two reads instead of three**: `readOperationAtOffset` reads
  the payload and its CRC32 in one call (they are contiguous on disk) into the buffer
  that already holds the header. Same results and errors; files are unchanged. From
  [ADR 0015](docs/adr/0015-lockfree-readonly-sessions.md).

### Fixed

- **Writes made after a crash in the middle of `insertMany`, `updateMany` or `deleteMany`
  are no longer lost.** The next `open()` ignored the unfinished batch but left its `txnb`
  record in the file. Later writes were read as part of that batch, so they disappeared on
  the following open, and the database stopped opening (`nested transaction begin`) once
  another batch was written. `open()` now truncates the file back to the start of the
  unfinished batch and sets `db.recovered`. See
  [ADR 0026](docs/adr/0026-uncommitted-batch-recovery.md). New benchmark: `npm run
  bench:recovery --workspace benchmarks`.
- **Same data loss without a crash:** a batch method that threw while writing (disk full,
  or a value the encoder rejects, such as a `BigInt` in JSON) also left its `txnb` behind.
  The file is now truncated back to where the batch started before the error is rethrown.
- **Files already affected open again**, and later writes are recovered where they can be
  identified. Writes that look like the unfinished batch (such as `insertOne` into the same
  collection right after a crashed `insertMany`) cannot be told apart from it and are
  discarded: keep a copy of an affected file before opening it with this version.

- **`compact()` no longer makes a database unopenable after an index was dropped and
  recreated with a different definition** (type, `unique` flag or partial filter).
  Compaction kept both `idx1` records while discarding the `dropi` between them, so the
  next open replayed two conflicting definitions and threw `Index already exists on …`.
  Only the `idx1` record matching the live index is now kept. Files already compacted by
  0.2.1 or earlier after such a sequence open again: on replay, a later `idx1` with a
  conflicting definition replaces the earlier one (the last definition wins, as before
  compaction), and the next `compact()` drops the stale record.

- **`npm test` and `npm run test:coverage` work again on Node 18 and 20**, as promised
  by `"engines": { "node": ">=18" }`. The test files were passed as a quoted glob
  (`'tests/*.test.ts'`), which only Node 21+ expands itself; Node 18/20 failed with
  `Could not find '…/tests/*.test.ts'`. The glob is now left to the shell (Node 21+ still
  expands it where the shell does not, e.g. `cmd.exe` on Windows).

### Documentation

- README repositioned around the original use case: a schema-less, persistent document
  store for local tools. New sections *When to pick what* (pocket-db vs NeDB, lowdb,
  LokiJS, better-sqlite3 / `node:sqlite`), *Coming from NeDB?* and *Performance → At
  scale* (measurements on the 1.1GB benchmark file and the 3.09GB production file).
- New guide [docs/migrating-from-nedb.md](docs/migrating-from-nedb.md): API mapping,
  differences to watch for, and a one-shot migration script.
- Examples live in the separate [pocket-examples](https://github.com/AxFab/pocket-examples)
  repository, linked from the README (new: an HTTP fetch cache and a NeDB migration).
- npm description and keywords updated (`nedb`, `nedb-alternative`, `mongodb`,
  `local-database`, …); same positioning in `llms.txt` and the documentation site.

## [0.2.1] — 2026-11-08

Upgrading from 0.2.0: database files are unchanged. One behaviour change to check
before upgrading: **`find()` without `sort()` no longer returns documents in insertion
order** (see *Changed*).

### Added

- **`_id` range queries and keyset pagination.** `$gt`/`$gte`/`$lt`/`$lte` on `_id` are
  answered by the primary index (a sorted view built on first use, copy-on-write so open
  cursors keep their snapshot), and `sort({ _id: 1 | -1 })` no longer reads every document
  before the first result. The MongoDB idiom
  `find({ _id: { $gt: last } }).sort({ _id: 1 }).limit(n)` costs O(log n + n) per page and
  stays exact when documents are written between pages; `find().sort({ _id: -1 }).limit(10)`
  returns the latest documents without reading the others. On a 593K-document collection:
  40 pages of 250 in 57ms (146ms with `skip`), the 10 latest documents in 0.2ms. See
  [ADR 0022](docs/adr/0022-id-ordered-view-and-id-pagination.md).
- **`db.verify()` and the `verify` open option.** `verify()` decodes every live document
  (bounded reads, superseded versions skipped) and returns a report of the invalid ones
  (collection, id, offset, reason) without throwing; `open({ verify: true })` fails on the
  first invalid document of a collection without indexes, restoring the check replay no
  longer does. On a 1.1GB file (1.16M documents), `verify()` takes 6.7s. See
  [ADR 0024](docs/adr/0024-document-verification.md).
- **`maxReadBytes` open option** (default 8MiB): upper bound of every read from the
  database file — replay at `open()`, query scans, index builds. Peak read memory is
  about this value plus the largest document, whatever the size of the database. See
  [ADR 0021](docs/adr/0021-bounded-windowed-reads.md).

### Changed

- **Unsorted `find()` results are returned in file order, and their order is now
  documented as unspecified.** An updated document moves toward the end of the
  results. Code that relied on insertion order must use `sort()`. Match-all pagination
  (`find().skip(k).limit(n)`) still returns exact slices, stable under updates; filtered
  pagination without `sort()` is only stable if nothing is written between pages. Use
  `sort({ _id: 1 })` for exact pages under concurrent writes.
- **`open()` builds indexes in one pass at the end of replay.** Replay no longer decodes
  documents: it only reads each record's identity to rebuild the primary indexes. Each
  collection with indexes then reads its live documents once and feeds all its indexes,
  instead of re-reading and decoding the whole collection for every index created after
  its documents. On a 1.1GB file with 3 such indexes, `open()` went from 24s to 19s
  (11s with the CRC change below). A document whose body cannot be decoded (the
  record CRC is still checked) now fails `open()` only in an indexed collection; elsewhere
  it fails when it is read. `createIndex()` on a populated collection now feeds only the
  new index.
- **CRC-32 uses `zlib.crc32` when available** (Node 20.15 / 22.2 and later; same values,
  JS fallback kept for Node 18): about 40x faster, it was most of the replay time on large
  files. Also speeds up `stats()` and `compact()`, which no longer decode documents either.

### Fixed

- **Reads of 2GiB or more no longer throw `RangeError [ERR_OUT_OF_RANGE]`.**
  `fs.readSync` rejects a `length` of 2^31 bytes or more in a single call, and the
  internal `readExact` helper requested the whole range at once. Any bulk read
  spanning 2GiB or more of the log crashed: `find()` without `limit` (with 2 or
  more candidates), `count()` with a query, `sort()`, `compact()`, and `open()`
  when replaying an index created after its collection's documents (the database
  could not be opened at all). Each `readSync` call is now capped at 512MiB
  (`MAX_READ_CHUNK_BYTES`). Combined with the windowed reads below, no read is
  sized by the data anymore.
- **A failed `open()` no longer leaks the file descriptor.** When opening threw after the
  file was opened (corrupt record, unique conflict found while building indexes), the
  lock was released but the descriptor stayed open.
- **Queries and index builds no longer read buffers as large as the data they cover.**
  A query whose candidates were spread across the file (a selective index lookup on an
  updated log, or a full scan of a collection interleaved with others) read the whole
  span from its first to its last candidate in one buffer: on a 3GB database a 2-result
  query read up to the whole file, and `find().toArray()`, `count()`, `sort()`,
  `createIndex()` or an index replayed at `open()` could run out of memory. Every
  multi-record read now goes through windows that start at 64KiB, double up to
  `maxReadBytes`, and skip gaps larger than 64KiB; isolated records are read on their
  own. `findOne()` keeps reading only its first window. Supersedes
  [ADR 0016](docs/adr/0016-bounded-candidate-range-read.md) and
  [ADR 0018](docs/adr/0018-lazy-bulk-read-by-limit.md); see
  [ADR 0021](docs/adr/0021-bounded-windowed-reads.md).

## [0.2.0] — 2026-10-03

Upgrading from 0.1.x: existing database files open unchanged, and no migration or
`compact()` is needed. Two things to know before upgrading:

- **Query results can change for array fields** (`$ne`/`$nin` and element matching,
  see *Changed* below).
- **A database that uses a partial index cannot be opened by earlier versions** (they
  reject the index record). Databases that never use partial indexes stay readable by
  0.1.x, and the new `.lock` file format (`pid:hostname`) is understood by 0.1.x too.

### Added

- **Multikey indexes** — a `string`/`number` index on an array field now indexes
  every distinct element of the index's type, so `find({ tags: "x" })` and
  `find({ scores: { $gt: 90 } })` are answered by the index. Automatic: no option
  and no change to the `idx1` record; existing indexes pick it up on the next
  `open()`. `unique` applies per element. See
  [ADR 0020](docs/adr/0020-multikey-and-partial-indexes.md) and
  [docs/indexes.md](docs/indexes.md#multikey-indexes).
- **Partial indexes** — `createIndex(field, { type, partialFilterExpression })`
  indexes only the documents matching a filter (any query, stored as JSON; no
  `RegExp` instances — use `$regex` with `$options`). The planner only uses such an
  index for queries that contain each top-level condition of the filter. With
  `unique`, only matching documents are constrained (e.g. unique `email` among
  non-deleted users). `getIndexes()` and the `createIndex()` result expose the
  filter. The filter is stored as an optional trailing section of the `idx1` record;
  records for non-partial indexes are unchanged. See
  [docs/indexes.md](docs/indexes.md#partial-indexes).
- **`Database.recovered`** — `true` when `open()` discovered and recovered from
  an incomplete or corrupt trailing record in the database file (see Fixed,
  below); `false` on an ordinary clean open. Lets callers log or surface that
  a previous run crashed mid-write.
- **`Query` type** exported from the package root (it appears in the signature of
  `partialFilterExpression`).
- `benchmarks/index-features.ts` (`npm run bench:index --workspace benchmarks`) and
  `benchmarks/lock.ts` (`bench:lock`).

### Changed

- **Array fields now match element-wise in queries** (MongoDB-style), for every
  array field, indexed or not: `$eq`, `$in`, `$gt`, `$gte`, `$lt`, `$lte` match
  when any element matches (`$eq`/`$in` still match the whole array), and
  `$ne`/`$nin` are their negations. **Behaviour change:** `{ tags: { $ne: "x" } }`
  no longer matches documents whose `tags` array contains `"x"`, and
  `{ tags: "x" }` now matches `tags: ["x", "y"]`. `$exists`, `$type`, `$regex` and
  update operators (`$pull`) are unchanged. See
  [docs/query.md](docs/query.md#array-fields).
- **The `.lock` file now contains `pid:hostname`** instead of just the PID (see the
  lock entries under Fixed). Lock files written by earlier versions are still
  understood.

### Fixed

- **Creating an index could change `find()` results** — a `StringIndex` answered
  an `$eq`/`$in` operand that is not a string (`{ role: 5 }`, `{ role: null }`)
  with "no candidates", and a `NumberIndex` silently dropped non-number operands
  of `$in` (`{ n: { $in: [2, "x"] } }`), although documents holding those values
  exist (they just are not in the index). An index now only answers operands of
  its own type and otherwise lets the planner fall back to a scan. A query with an
  operand of another type against an index therefore scans instead of returning an
  empty set instantly.
- **A lock left by the same PID blocked `open()` after a container restart** — the
  lock file held only a PID, and a lock whose PID equalled the current process's own
  was always treated as live. A service in Docker that restarts gets the same PID
  again (often PID 1), found its own previous lock and refused to open. The lock
  file now contains `pid:hostname` (legacy PID-only locks are still understood) and
  the process tracks the lock paths it holds in memory: a lock with our own PID and
  hostname that this process does not hold is reclaimed, while a second open of the
  same path in the same process, a lock from another hostname, or a legacy lock with
  a live PID are still refused. The blocked error now includes the hostname. See
  [ADR 0010](docs/adr/0010-single-process-file-lock.md) and the `File locking`
  section of the README for the decision table and known limitations
  (`worker_threads`, shared volumes, manual removal of a surviving lock).
- **A lock held by a process of another user was treated as stale** — the liveness
  probe (`process.kill(pid, 0)`) throws `EPERM` for a live process we are not allowed
  to signal, which was interpreted as "dead". `EPERM` now means alive; only `ESRCH`
  (and other errors) mean dead.
- **`FileLock.acquire()` leaked an empty lock file and file descriptor if writing the
  lock content failed** — it now closes and removes the file before rethrowing.
- **A crash mid-write could make the whole database permanently unopenable** —
  `open()` previously threw on any incomplete or CRC-invalid record, including
  the one, unavoidable case an append-only, crash-oriented design should
  survive by construction: a process killed mid-`appendOperation`, which can
  only ever leave the *last* record in the file torn. That single trailing
  record was enough to make every document in the file permanently
  inaccessible. `FileStorage.readOperations()` now detects a torn or corrupt
  trailing record — too short a header, a declared length past the end of the
  file, or a CRC32 mismatch on a record nothing else follows — and recovers
  automatically: the file is truncated back to its last valid record and
  `open()` proceeds normally, discarding only the one unfinished write.
  Corruption that is *not* on the trailing record (valid records both before
  and after it) is left untouched and still fails `open()`/`stats()`/`compact()`
  hard, since silently discarding it could drop or misplace live data in a way
  a pure tail-truncation cannot. See
  [ADR 0019](docs/adr/0019-torn-tail-recovery-on-open.md) and
  [docs/storage.md](docs/storage.md#corruption-policy)'s Corruption Policy.

## [0.1.5] — 2026-08-15

### Fixed

- **Reading pre-0.1.4 databases with indexes crashed on open** — 0.1.4 added a "unique"
  byte to the `idx1` (create index) log record, inserted right after the type byte. Files
  written before 0.1.4 don't have that byte, so `decodeCreateIndexPayload` misread the first
  byte of the field-name length as the unique flag and threw `Invalid create index
  operation: unique flag must be 0 or 1.` on `open()` for any database that had a
  secondary index created before the 0.1.4 upgrade. The decoder now tries the current
  (post-0.1.4) layout first and falls back to the legacy layout — defaulting
  `unique: false`, matching the documented default — when the current layout doesn't
  validate. Existing `.pdb` files with indexes created on 0.1.0–0.1.3 now open normally
  again; no migration or `compact()` is required.
- **`open()` could be OOM-killed on large databases** — replay of the operation log read
  the entire file into a single in-memory `Buffer` before processing any record; a ~1.9GB
  `.pdb` file OOM-killed `open()` on a 3.8GB-RAM machine, and `stats()`/`compact()` shared
  the same code path. Replay now streams the log through a bounded sliding window
  (`FileStorage.readOperations()`, 8MiB default, `DEFAULT_REPLAY_CHUNK_BYTES`), so peak
  memory during `open()`/`stats()`/`compact()` is a small multiple of the window size
  instead of the file size. See [ADR 0017](docs/adr/0017-streaming-replay-buffer.md).
- **Multi-candidate reads pre-loaded the whole file** — any `find()` returning ≥ 2
  candidates, and rebuilding a secondary index on an already-populated collection
  (`createIndex()`, or replaying an `idx1` record for a collection that already had
  documents), read the *entire* database file into memory regardless of how few
  documents were actually needed. Reads are now bounded to the minimum contiguous byte
  range that covers the candidates involved (`FileStorage.readBulkRange`), so a query or
  index rebuild against a large database only pays for the span its candidates occupy.
  See [ADR 0016](docs/adr/0016-bounded-candidate-range-read.md).
- **`skip()` read and decoded every skipped document one at a time** — on a match-all
  query, `skip(N)` used to read and discard `N` documents individually before yielding
  the first result. It now jumps `currentIndex` straight past them with zero reads when
  the residual query is match-all; a non-match-all query still evaluates each candidate,
  since `skip` counts *matching* documents.
- **`findOne()`/`find().limit(N)` paid for a full bulk read meant for the whole candidate
  set** — the multi-candidate fix above made `find()` eagerly bulk-read the entire
  candidate span before returning the cursor, so a `findOne()` (`find(query).limit(1)`)
  on a large, unindexed, high-match-rate query paid that same full-span cost just to
  return one document. The bulk-range decision is now made lazily, on the first candidate
  read, and deferred behind an active `limit`: below 2 candidates it's skipped entirely
  (as before); with no `limit` set the whole span is still read up front; with a `limit`
  set, candidates are read one at a time instead, escalating to a single bulk read only
  if 256 per-record reads (`MAX_PER_RECORD_READS_BEFORE_BULK_ESCALATION`) go by without
  satisfying the limit. `count()` and the sorted path always force the full bulk read
  regardless of `limit`, since both need every candidate anyway. See
  [ADR 0018](docs/adr/0018-lazy-bulk-read-by-limit.md).

### Tooling

- **Large-scale benchmark utility** (`benchmarks/large-scale.ts`, `npm run bench:large`)
  — measures pocket-db alone against real, multi-hundred-megabyte to multi-gigabyte
  `.pdb` files: replay time at `open()`, index rebuild cost, `stats()` scan time, and
  worst-case unindexed lookups. Read-only by default (mutates only the `.lock` file);
  `--rebuild-indexes` opts into additionally measuring index rebuild cost by dropping and
  recreating every existing index against a copy. Building it is what surfaced the two
  large-database memory issues fixed above.
- **`npm run bench -- --runs=N`** — re-runs the full benchmark suite (setup → every case →
  teardown, per adapter) `N` times and reports the median ops/sec per case, with the
  min/max spread shown alongside it, so a single GC pause or OS scheduling blip no longer
  skews the reported number the way a `--runs=1` sample can. Defaults to `1` (previous
  single-sample behaviour) when omitted.

### Documentation

- Added [docs/adr/](docs/adr/README.md), a set of Architecture Decision Records:
  - 13 retroactive records (0001–0013), Accepted, documenting existing decisions:
    append-only storage, the binary file format, replay-based startup, cursor snapshot
    semantics, the transaction envelope, secondary-indexing strategy, unique-constraint
    checks, the optional document cache, in-place compaction, the single-process file
    lock, the ESM/CJS build, synchronous writes, and the ObjectId format.
  - 3 new records (0016–0018), Accepted, for the read-path fixes above: bounded
    candidate-range reads, the streaming replay buffer, and the lazy/adaptive bulk-range
    read keyed on `limit`.
  - 2 new records (0014–0015), Proposed and **not yet implemented**: cloning the live
    data set to a new file for backups, and lock-free readonly sessions coexisting with a
    single writer via a sidecar generation counter.
- `CLAUDE.md` and [docs/storage.md](docs/storage.md) updated to describe the bounded-range
  read and streaming-replay behaviour.

---

## [0.1.4] — 2026-07-07

### Added

- **Unique indexes** — `createIndex(field, { type, unique: true })` (default `unique: false`)
  turns a secondary index into a uniqueness constraint. Enforced on `insertOne`,
  `insertMany`, `replaceOne`, `updateOne`, and `updateMany`, checked *before* the operation
  is appended to the log (writes are append-only and cannot be rolled back). Sibling
  documents within the same `insertMany`/`updateMany` batch are checked against each other
  as well as against the collection. In-place writes may keep their own existing value.
  Only values matching the index's own type participate — a missing field or a
  differently-typed value never conflicts. Creating a `unique` index over a collection
  that already contains duplicates detects the conflict, leaves nothing persisted, and
  throws. The constraint is itself persisted in the `idx1` log record and survives reopen
  and `compact()`. `IndexInfo` and `CreateIndexResult` now report `unique: boolean`. See
  [docs/indexes.md](docs/indexes.md).
- **`Collection.distinct(field, query?, options?)`** — returns the distinct values held by
  `field` across documents matching `query` (default: all documents). Values are compared
  by deep equality (the same rule `$eq`/`$in` use: strict equality for primitives,
  JSON-structural equality for arrays/objects), so distinct array/object contents are
  preserved rather than collapsed into a single bucket. Documents missing `field` don't
  contribute a value. Internally reuses `find(query)`, so an index on `field` (or on the
  query) narrows candidates as usual. Throws once the result would exceed
  `options.limit` (default `100`) — reading stops as soon as the limit would be exceeded,
  rather than scanning the whole collection first. New `DistinctOptions` type exported from
  the package root. See [docs/query.md](docs/query.md#distinct-values).

### Fixed

- **Lock leak on failed `open()`** — if `FileStorage.open()` threw after the `.lock` file
  was acquired (e.g. an unreadable or corrupt database file), the lock was never released,
  permanently blocking future opens of that file until the `.lock` was removed by hand.
  `open()` now releases the lock on any error during initialization before rethrowing.
- **Stale-lock acquisition could recurse without bound** — `FileLock` retried acquisition
  by recursive call after clearing a stale lock; a lock file that kept reappearing (or
  couldn't be removed) could recurse indefinitely. Acquisition is now a bounded loop (3
  attempts) that raises a clear error instead of overflowing the stack.

### Tooling

- Repository cleanup: tightened `.gitignore`/`.npmignore`, dependency and lint config
  updates, `benchmarks/package.json` housekeeping.
- Benchmark suite extended with a `distinctByRole` case (3-value `role` field) and
  `Adapter.distinctRole()` implemented across all five adapters — pocket-db's `distinct()`,
  SQLite `SELECT DISTINCT` (index scan via `idx_role`), and a linear scan-and-dedupe for
  lowdb, LokiJS, and the JSON-file adapter.

### Documentation

- Corrected `CLAUDE.md`'s development-status notes: `durability: "strict" | "relaxed"` is
  implemented (moved out of the "planned" list into "V1 complete"), and clarified that
  `$or`/`$nor` query evaluation is already fully supported — only *index-assisted planning*
  for disjunctive queries remains a full-scan fallback and is still planned for V2.
- Fixed stale claims in `docs/storage.md` and `docs/compact.md` that file locking and the
  `durability` option were not implemented — both have shipped since `0.1.1`/`0.1.2`.
  `docs/storage.md` now also documents the BSON/AMF3 serialization formats (previously
  described as JSON-only).
- `docs/query.md` was missing `$ne`, `$gte`, `$lte`, `$nin`, `$not`, `$or`, and `$nor`
  entirely, and its `CompiledQuery` type omitted `OrPredicate`/`NorPredicate`. All seven
  operators are now documented, and the type definition matches `src/search/types.ts`.

---

## [0.1.3] — 2026-06-16

### Added

- **Hot-document cache** (opt-in, off by default) — a per-collection, byte-bounded LRU of
  parsed "hot" documents. Enable with `Collection.enableCache(maxBytes)`, inspect with
  `Collection.cacheStats()`, and turn off with `Collection.disableCache()`. It is keyed by
  `_id` and versioned by file offset, so it stays correct across updates, deletes,
  compaction, and open cursors (the cursor-snapshot invariant is preserved), and it returns
  deep-cloned, caller-owned documents. Repeated single-document reads are ~2.9× faster and
  full scans ~1.8× faster on the JSON benchmark; when disabled no cache object is allocated,
  so the read/write paths pay only a single `null` check. New `DocumentCacheStats` type
  exported from the package root. See [docs/cache.md](docs/cache.md).
- **`Database.stats()` and `Collection.stats()`** — usage statistics: size on disk,
  document / collection / index counts, total operation and tombstone counts, and live /
  dead byte totals (the space `compact()` would reclaim). New `DatabaseStats`,
  `CollectionStats`, and `StorageStatsCore` types exported.
- **Query operators `$type` and `$regex`** — `$type` matches a field by its JSON type
  (single name or array of names); `$regex` (with `$options`, a `RegExp` value, or a bare
  `RegExp` shorthand) matches string values, rejecting the stateful `g` and `y` flags.
- **Update operators `$mul`, `$rename`, `$currentDate`, `$addToSet`, `$pop`, `$pull`,
  `$pullAll`** — joining the existing `$set` / `$unset` / `$inc` / `$min` / `$max` / `$push`.

### Changed

- Benchmark suite extended with a cache-vs-no-cache `pocket-db (relaxed-json-cache)` adapter
  and a `findByIdHot (16)` hot-working-set case.
- Benchmark output reworked to stay readable as adapters and operations grow: the console
  now prints a width-aware, per-operation ranked view, and `npm run bench` writes the full
  matrix to `benchmarks/RESULTS.md` and `benchmarks/results.json`.

### Tooling

- Added an ESLint setup (flat config, `typescript-eslint`) with `npm run lint` /
  `npm run lint:fix`; `lint` now runs as part of `prepublishOnly`.

### Documentation

- New [docs/cache.md](docs/cache.md) article covering the cache internals (id keying, offset
  versioning, eviction, ownership/cloning, benchmarks, and limitations).
- Documented the **safe-reads** guarantee in the README: every query result is an
  independent, caller-owned copy, so mutating it never corrupts stored data — including
  reads served from the cache.

> Note: the new query and update operators above were merged after the `v0.1.2` tag, so they
> are recorded here in `0.1.3` rather than retroactively under `0.1.2`.

---

## [0.1.2] — 2026-06-08

### Fixed

- **Critical CJS import fix** — CommonJS consumers (`require('@axfab/pocket-db')`) were
  broken due to a missing `tsconfig.cjs.json` and incorrect package exports wiring. This
  release adds a proper CJS build pipeline and verifies both ESM and CJS entry points.

### Added

- **`durability` option** in `OpenOptions` — controls `fsync` behaviour after every write:
  - `"relaxed"` (default) — skips `fsync`; writes reach the OS page cache. Faster; suitable
    when data loss on a hard crash is acceptable.
  - `"strict"` — calls `fsync` after each `appendOperation`, guaranteeing the kernel has
    flushed data to durable storage before the call returns. One extra syscall per write.
- **`serialization` option** in `OpenOptions` — selects the document encoding format when
  creating a **new** database file. Existing files are unaffected (format is read from the
  file header):
  - `"json"` (default) — documents stored as UTF-8 JSON.
  - `"bson"` — documents stored as BSON (Binary JSON), supporting double, string, document,
    array, boolean, null, int32, int64.
  - `"amf3"` — documents stored as AMF3 (Action Message Format 3), a compact binary format
    supporting undefined, null, boolean, integer, double, string, array, and object.

### Changed

- Binary encoders (BSON, AMF3) now use a single pre-allocated `WriteBuffer` for all
  encoding, eliminating per-field allocations and reducing GC pressure on write-heavy
  workloads.

---

## [0.1.1] — 2026-05-31

Small fixes of the first release. README and a few utilities functions.

- Add alias `pocketDb()` instead of `open()`
- `db.getCollections(): string[]`
- `db.existsCollection(name: string): boolean`
- `col.indexes: readonly SecondaryIndexDefinition[]`
- `col.getIndexes(): { name: string; type: string }[]`
- `col.existsIndex(name: string): boolean`

---

## [0.1.0] — 2026-05-21

First public release. Covers everything needed to use pocket-db as an embedded
document store in a Node.js application.

### Storage engine

- Append-only single-file format with 4-byte operation identifiers, length-prefixed payloads, 4-byte alignment, and CRC32 integrity checks on every record.
- Variable-length U29 integer encoding for compact payload length representation.
- Atomic batch replay: operations wrapped in `txnb`/`txnc` transaction envelopes are applied in full or not at all on crash recovery.
- File locking via a `.lock` file containing the writer PID; stale locks from dead processes are detected and cleared automatically.
- Manual compaction (`db.compact()`) rewrites the file in a single forward pass, discarding dead records and refreshing all in-memory indexes.

### Collections and documents

- Named collections created on first access and persisted to the log.
- JSON documents with auto-generated `_id` (24-character hex, 12-byte ObjectId layout: 4-byte timestamp, 5-byte process-random, 3-byte counter).
- `insertOne`, `insertMany`, `findOne`, `find`, `countDocuments`.
- `updateOne`, `updateMany` with operators: `$set`, `$unset`, `$inc`, `$min`, `$max`, `$push`.
- `replaceOne` (by id or by document with `_id`).
- `deleteOne`, `deleteMany`.
- `insertMany`, `updateMany`, `deleteMany` are crash-safe via transaction envelopes.

### Query operators

`$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`, `$nin`, `$exists`, `$not`, `$and`, `$or`, `$nor`.

### Cursor

- Lazy evaluation: candidates are snapshotted at `find()` time; subsequent writes do not affect open cursors.
- Bulk-read optimisation: when ≥ 2 candidates are selected, all their byte ranges are fetched in a single `readSync` call.
- `sort()` up to 4 fields, ascending or descending. Missing/null/NaN values sort first in ascending, last in descending.
- `skip()` and `limit()`.
- `count()` fast path for match-all queries (no document reads).

### Secondary indexes

- `StringIndex`: equality and `$in` lookups on string fields.
- `NumberIndex`: equality, `$in`, and range (`$gt`, `$gte`, `$lt`, `$lte`) lookups on numeric fields via a maintained sorted array.
- Index definitions are persisted to the log and rebuilt from it on every open.
- Query planner picks the most selective available index per query; disjunctive queries (`$or`, `$nor`) fall back to a full collection scan.
