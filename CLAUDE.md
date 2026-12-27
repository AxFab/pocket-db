# CLAUDE.md

This file provides guidance to Claude when working with code in this repository.

## Project Synopsis

Pocket DB is an embedded NoSQL document database for Node.js, persisted in a single append-only file. The design is inspired by SQLite (single-file, embedded) and MongoDB (document model, familiar API), but intentionally compact. Target use cases: desktop apps, CLI tools, Electron apps, prototypes, local servers, plugins, structured caches.

The core constraint is **never reserializing the entire database on write**. All writes are append-only records; the in-memory state is rebuilt by replaying the log at open time.

## Commands

```bash
npm install          # install dependencies (typescript, @types/node, eslint, tsx)
npm run build        # compile TypeScript → dist/ (ESM + CJS, see below)
npm test             # run all tests directly from .ts via tsx, no build needed
npm run test:coverage # same, with Node's native coverage instrumentation
npm run bench        # run the benchmark suite (separate "benchmarks" workspace)
npm run bench:lock --workspace benchmarks  # file-lock micro-benchmark (acquire/reclaim/parse)
npm run bench:index --workspace benchmarks # multikey/partial index benchmark (pocket-db only)
npm run bench:clone --workspace benchmarks # cloneToFile vs. raw copy vs. compact, findOne by _id
npm run bench:encryption --workspace benchmarks # plain vs. encrypted: writes, open, reads, compact, clone
npm run bench:recovery --workspace benchmarks # open() after a crash mid-batch vs. a clean open
npm run lint         # eslint .
npm run check:dist   # fail if dist/ does not match src/
npm run release      # lint, test, build, check the package, publish (add `-- --dry-run` to rehearse)
npm run release:all  # check pocket-db and its companions together (`-- --publish` to release, `-- --align` to update them)
```

CI (`.github/workflows/ci.yml`, GitHub Actions) runs `npm run lint`, `npm test` on Node 18/20/22/24/26 (plus Node 26 on Windows) and `npm run build` with an ESM/CJS load smoke test, on pushes and PRs to `develop`/`main`. Dependencies are installed with `npm ci --ignore-scripts` (skips better-sqlite3's native build, only needed by benchmarks). Keep the `npm test` glob unquoted: Node 18/20 do not expand globs themselves.

Publishing goes through `npm run release` (`scripts/release.ts`) only, usually started by `npm run release:all -- --publish` (`scripts/release-all.ts`; decisions in `scripts/release-plan.ts`, tested by `tests/release-plan.test.ts`), which also covers pocket-shell, pocket-desk and pocket-examples: same major.minor everywhere, tests in fresh clones, tags. It never commits. `package.json` is `"private": true` on purpose, so a plain `npm publish` fails: with `ignore-scripts=true` npm skips `prepack`, which is how 0.3.0 was published with a stale `dist/`. Do not move these checks into npm hooks.

To run a single test file:
```bash
node --import tsx --test "tests/indexes.test.ts"
```

To run tests matching a name pattern:
```bash
node --import tsx --test --test-name-pattern="creates a string index" "tests/*.test.ts"
```

Benchmarks live in `benchmarks/`, a separate npm workspace (`pocket-db-benchmarks`) so
comparison-only dependencies (better-sqlite3, lokijs, lowdb) never pollute the
published package's own `devDependencies`.

## Architecture Overview

### Layer Diagram

```
src/api/          ← public surface: open(), Database, Collection, Cursor, DocumentCache
src/search/       ← query compilation, evaluation, sort, document update operators
src/indexes/      ← primary index, secondary indexes (string/number), IndexManager
src/storage/      ← file format, binary encoding, CRC32 validation, file lock
src/native/       ← reserved for future C backend (empty, interfaces only)
```

### File Storage (`src/storage/`)

`FileStorage` is the lowest layer. It wraps a synchronous Node.js file descriptor (`node:fs` sync API — `readSync`, `writeSync`). Every write goes through `appendOperation(identifier, payload)`, which:
1. uses the in-memory `currentOffset` counter to get the write offset (initialized from `fstatSync` once at open, then maintained internally),
2. encodes the record as `[4-byte identifier][4-byte payload length][N-byte payload][4-byte CRC32]`,
3. writes it atomically (retry loop), advances `currentOffset` by `record.byteLength`, and returns the offset.

Reading a document later means calling `readOperationAtOffset(offset)` — only the bytes for that one record are read from disk, in two reads: the 8-byte header, then payload + CRC32 together (contiguous on disk) into the same buffer (ADR 0015, implemented part).

All reads go through the internal `readExact(fd, length, position)`, which loops over partial reads and caps each `readSync` call at `MAX_READ_CHUNK_BYTES` (512MiB): Node rejects a single `readSync` `length` of 2^31 bytes or more (`ERR_OUT_OF_RANGE`), even though the destination `Buffer` may be larger. The cap bounds syscall size, not memory: the buffer is still allocated at full length. `readExact` is exported only for `tests/read-exact.test.ts`.

**Windowed multi-record reads (`createRecordReader(offsets)` → `WindowedRecordReader`, `src/storage/windowed-reader.ts`):** given record start offsets in ascending order, `read(index)` returns each record, loading bounded windows on demand. A window starts at the requested record and extends over following offsets while consecutive starts are ≤ `MAX_READ_GAP_BYTES` (64KiB) apart and the window stays within its budget; the budget starts at `INITIAL_READ_BYTES` (64KiB, or `maxReadBytes` if smaller) and doubles after every window up to `maxReadBytes` (open option, default `DEFAULT_MAX_READ_BYTES` = 8MiB). A window holding a single record is not read as a window (plain `readOperationAtOffset`). The window ends at the next requested record's start when it is close by (exact bound, records never overlap), otherwise at an estimate; a record that spills past the window is read on its own. A descending step in the offsets ends a window (the array may be a concatenation of sorted runs and may grow while in use). Windows are read with `FileStorage.readRawBytesInto` into **one scratch buffer per reader**, grown geometrically — never a fresh buffer per window: per-window allocations made V8 run full GCs on external-memory pressure (a 290K-document scan went from 8s to 14s). Peak memory O(`maxReadBytes` + largest record). Used by the cursor, `rebuildIndex()` (runtime `createIndex()`, feeds only the new index), `backfillIndexesAfterReplay()` and `refreshIndexesAfterCompaction()` (via `PocketCollection.forEachLiveDocument`), always over candidates sorted by offset. `compact()` and `stats()` only need record identities and use `decodePutDocumentIdentity` too. Replaces `readBulkRange` (ADR 0016) and the limit-based deferral (ADR 0018). See [ADR 0021](docs/adr/0021-bounded-windowed-reads.md).

**Streaming replay (`readOperations()`):** a generator over a bounded sliding read window (default `maxReadBytes`, 8MiB), not a whole-file `Buffer` — peak memory during `open()`/`stats()`/`compact()` is a small multiple of the window size, not the file size. See [ADR 0017](docs/adr/0017-streaming-replay-buffer.md).

**Binary encoding conventions:**
- All multi-byte integers are big-endian.
- Payloads are zero-padded to 4-byte alignment.
- `U29` (in `u29.ts`) is a variable-length 1–4 byte unsigned 29-bit integer used for string/JSON byte lengths, using the same high-bit continuation scheme as UTF-8.
- CRC32 is computed over `identifier + length_field + payload` (everything before the checksum).

**Operation identifiers** (4 ASCII bytes, defined in `constants.ts`):
| Magic | Meaning |
|-------|---------|
| `ncl1` | New collection |
| `dco1` | Drop collection |
| `idx1` | Create index |
| `dix1` | Drop index |
| `put1` | Put document (insert/replace/update — always a full document) |
| `del1` | Delete document |
| `txnb` | Transaction begin |
| `txnc` | Transaction commit |
| `hol0` | Hole marker (used by compaction to pad dead space; silently skipped on replay) |

### At-rest encryption (`src/storage/encryption.ts`, ADR 0025)

Optional, via the `encryptionKey` open option (passphrase string → scrypt N=2^17 r=8 p=1; 32-byte `Uint8Array` → HKDF-SHA256). Implemented entirely inside `FileStorage`, so every layer above sees plaintext payloads: `appendOperation`/`writeOperationAt` seal, `readOperationAtOffset`/`readOperations`/`WindowedRecordReader` (via the optional `RecordSource.openPayload`) open. Sealed payload = `[12-byte random nonce][ciphertext][16-byte tag]`, AAD = identifier + 8-byte BE record offset (records cannot be moved/swapped/relabelled). The offset is AAD, **never the nonce**: torn-tail truncation and compaction reuse offsets under the same key. Constant 28-byte overhead (alignment and in-place re-seal length preserved). CRC32 covers the sealed bytes, so torn-tail recovery works unchanged; an authentication failure always throws (decrypted outside the torn-tail `try`). Encrypted files use the **extended header** (`src/storage/file-header.ts`): format major 1 (`FORMAT_MAJOR_VERSION_EXTENDED`), a uint32 `dataStart`, then header extensions in the record envelope up to `dataStart`; an identifier starting with an uppercase letter is critical (unknown → `open()` fails), lowercase is ancillary (unknown → skipped). Encryption is the critical `ENC1` extension (KDF id/params, 16-byte salt, key check whose AAD is the whole header minus the key-check nonce/tag/CRC, so every header byte is authenticated); header extensions are never encrypted. Plain files keep the 12-byte version 0 header. Records start at `storage.dataStart` (80 for an encrypted file) — use `dataStart`, not `FILE_HEADER_BYTES`, for the first record. Replay, `stats()` and `compact()` liveness use `readOperations(undefined, { putIdentityOnly: true })`: `put1` identities are peeked unauthenticated (`RecordCipher.peekPrefix`, one AES-ECB keystream block) and bodies are authenticated when read; every other record type is fully authenticated. `compact()` re-seals moved records for their new offsets; `cloneToFile(path, { encryptionKey })` keeps (omitted), changes (key) or removes (`null`) encryption. Opening an encrypted file without/with a wrong key, or a plain file with a key, throws. `Database.encrypted` reports the mode.

### File Lock (`src/storage/file-lock.ts`)

`FileLock.acquire(dbPath)` creates a `.lock` file next to the database using `openSync` with the `wx` (exclusive create) flag. The lock file contains `pid:hostname` (legacy PID-only locks are still understood). On conflict `decideLockAction()` (a pure function, decision table in its TSDoc) decides between blocked and reclaim from the PID, the hostname and a module-level registry of lock paths held by this process: a lock with our own PID and hostname is reclaimed only when the path is not in the registry (restarted container reusing PID 1), otherwise liveness is checked via `process.kill(pid, 0)`. A stale lock is removed and the acquire retried. `lock.release()` unlinks the lock file.

`open()` acquires the lock before opening storage and passes the lock instance to `PocketDatabase`, which releases it in `close()`.

### Startup / Replay (`src/api/database.ts` — `loadCollections`)

When `open()` is called, `PocketDatabase` reads every operation record sequentially from the file and replays them:
- `ncl1` → registers a `PocketCollection`.
- `dco1` → removes the collection from the registry.
- `idx1` → registers an in-memory secondary index definition on the named collection (`createIndexFromReplay`), **without populating it**.
- `dix1` → removes the secondary index from the named collection.
- `put1` → updates the primary index entry for that document id to the current operation's file offset (latest write wins). Only the identity is decoded (`decodePutDocumentIdentity`: collection id + document id, the first 16 bytes of the payload); the document body is not decoded during replay.
- `del1` → removes the document id from the primary index and all secondary indexes.
- `txnb`/`txnc` → transaction envelope: operations between begin and commit are buffered and only applied when commit is found. If the log ends before `txnc`, the buffered operations are discarded and the file is truncated back to the `txnb` (`FileStorage.discardUncommittedTail`, reported through `Database.recovered`); a `txnb` left in place would swallow every later write. In files written by <= 0.2.1, writes may follow an abandoned batch: `replayLog()` applies them from the first record that cannot belong to it (`countBatchOperations`), skips the rest and warns. See [ADR 0026](docs/adr/0026-uncommitted-batch-recovery.md).
- `hol0` → silently skipped.

Replay fails hard if an operation references an unknown collection, or if a CRC check fails on a record that is not the last one in the file. An incomplete or CRC-invalid **trailing** record (evidence of a crash mid-`appendOperation`) is instead recovered automatically: `FileStorage.readOperations()` truncates the file back to the last valid record and replay continues, and `Database.recovered` reports whether this happened (see [ADR 0019](docs/adr/0019-torn-tail-recovery-on-open.md)). Corruption in the middle of the log, and a configurable `corruption` policy for that case, remain unimplemented (see `docs/storage.md`).

Replay reads the log through `FileStorage.readOperations()`'s bounded sliding window (not a whole-file buffer — see the Bulk-read/Streaming replay notes above), so `open()`'s peak memory is a small multiple of the window size regardless of file size. `loadCollections()` = `replayLog()` then, for each live collection, `backfillIndexesAfterReplay()`: a collection with at least one index reads its live documents once (sorted by offset, windowed reads via `forEachLiveDocument`), decodes each once and adds it to **all** its indexes, then checks every `unique` index with `findDuplicate()` (a conflict fails `open()` with the same "share the same value" error as `createIndex()`). Index contents are empty until then — nothing may read them during replay. Collections without indexes decode no document at open (a document whose body fails to decode is only detected when read; the record CRC is still checked) — unless the `verify` open option is set: `PocketDatabase` then runs `verifyUnindexedCollectionsOrThrow()` after the backfill, which fails `open()` on the first invalid document of an unindexed collection (ADR 0024). Startup cost is O(live documents of indexed collections), not O(documents × indexes) (ADR 0021, decision 3). `open()` closes the storage and releases the lock if construction throws.

**CRC-32** (`src/storage/crc32.ts`): `crc32()` is `zlib.crc32` when the runtime has it (Node ≥ 20.15 / 22.2), otherwise the table-driven `crc32Js` (Node 18). About 40x faster natively; it was most of the replay time on large files. `tests/crc32.test.ts` guards that both give the same values.

### Collection API (`src/api/collection.ts`)

`PocketCollection` holds:
- `InMemoryPrimaryIndex` — a `Map<string, { id, offset }>` keyed by document id hex string.
- `IndexManager` — holds zero or more `StringIndex` / `NumberIndex` instances.

Write path for `insertOne`:
1. Generate or validate the `_id` (24-char lowercase hex, 12-byte ObjectId format).
2. Merge `_id` into the document.
3. Call `storage.appendOperation(PUT_DOCUMENT_OPERATION, encodePutDocumentPayload(...))` → get back the file offset.
4. Update in-memory primary index and all secondary indexes with the new offset.

Batch methods (`insertMany`, `updateMany`, `deleteMany`) write their individual records through `FileStorage.appendTransaction()`, which wraps them in `txnb`/`txnc` and truncates the file back to the `txnb` if an append throws; in-memory changes are applied afterwards, giving atomic replay semantics. Never append a `txnb` any other way.

`updateOne`/`updateMany` work by reading the current document (via cursor), applying the update expression in memory, then appending a new `put1` record. The old record is never modified or removed — the primary index is just updated to point to the new offset. Compaction reclaims dead space.

`replaceOne(id, doc)` and `replaceOne(doc)` (with `_id` in doc) are both valid overloads.

`updateOne(id, update)` and `updateOne(query, update)` are both valid overloads.

`deleteOne(id)` and `deleteOne(query)` are both valid overloads.

`countDocuments(query?)` delegates to `find(query).count()`.

`distinct(field, query?, options?)` iterates `find(query)` via `cursor.next()` (no `toArray()` — reading stops as soon as the limit would be exceeded) and collects the distinct values of `field`, skipping documents where it is missing. Values are deduplicated with `valuesEqual` (same rule as `$eq`/`$in`: strict equality for primitives, `JSON.stringify` structural equality for arrays/objects), so distinct object/array values are preserved rather than collapsed to a single bucket. Throws once the result would exceed `options.limit` (default `DEFAULT_DISTINCT_LIMIT = 100`) — a high-cardinality guard, not a hard cap; callers can raise it.

### Cursor (`src/api/cursor.ts`)

`find(query)` compiles the query, asks `IndexManager.plan()` for a candidate set, and returns a `PocketCursor`. The cursor captures a **snapshot** of `{ id, offset }` pairs at the moment `find()` is called. Subsequent writes do not affect open cursors (important invariant — tests explicitly verify this). Each `next()` call reads the document at its stored file offset and evaluates the residual query against it.

**`count()`**: fast path when the compiled query is match-all (`{ type: "and", predicates: [] }`) — returns `candidates.length` with zero document reads. Otherwise scans all candidates and counts matches.

**`skip()` match-all fast path:** on the unsorted path, when the residual query is match-all, `applyMatchAllSkipFastPath()` drops the first `skipCount` candidates of the snapshot (`consumedCandidates = skipCount`) before the first candidate is read or sorted — every candidate counts toward `skip` unconditionally in that case, so which ones get skipped never depends on reading them (same reasoning as `count()`'s fast path above). A non-match-all query still reads and evaluates every skipped candidate, since `skip` counts *matching* documents. Sorting bypasses this entirely (`nextSorted()` always reads every matching candidate up front, skip or not).

**`sort(spec)`**: stores the sort spec (up to 4 fields, direction `1` or `-1`). When the first field is **`_id`**, `nextIdOrdered()` streams: candidates are put in id order without reads (a `CandidateRange` is already ordered — `isIdOrdered()`; any other list is copied and sorted with `compareById`), then read in batches (`INITIAL_SORT_BATCH` 64, doubling up to `MAX_ID_ORDER_BATCH` 4,096; for a match-all query capped by what the limit still needs; match-all `skip` drops candidates unread): each batch is sorted by offset, appended as a new ascending run to the cursor's windowed reader, decoded, and returned in id order (descending walks from the end). Otherwise, on the first `next()` call, `nextSorted()` reads all matching documents eagerly into a buffer, sorts them, then yields with skip/limit applied (index-provided order for number-indexed fields is proposed in ADR 0023, not implemented).

**Cache consultation:** `readCandidateDocument(candidate, forceFullRead?)` takes the full `{ id, offset }` candidate. When the cursor was given a `DocumentCache` (i.e. the collection has caching enabled), it calls `cache.get(id, offset)` first; a hit returns the cached clone with no read or decode. On a miss it reads (bulk buffer or single record), decodes, hands the decoded object to `cache.set(id, offset, doc)` by reference, and returns a clone. When the cache is `null` (default) this is the original read-and-decode path with only a single `null` check of overhead.

**File-order windowed reads (see [ADR 0021](docs/adr/0021-bounded-windowed-reads.md)):** the cursor reads candidates through a `WindowedRecordReader` over offset-sorted candidates (`sortCandidatesByOffset`, near-linear on the mostly-sorted snapshot). Unsorted path (`next()`): the match-all `skip()` fast path first drops the first `skip` candidates *of the snapshot* without reading or sorting them (O(1); page `k` of `find().skip(k*n).limit(n)` is the snapshot slice, stable under updates); then, without `limit`, all remaining candidates are sorted at once; with `limit`, they are sorted in batches doubling from `INITIAL_SORT_BATCH` (64) — for a match-all query a batch never exceeds what the limit still needs — so a `findOne()` sorts 64 candidates, not the whole snapshot (sorting everything cost 10–50ms on 290K candidates). `count()` and the sorted path (`forEachCandidateInFileOrder`) sort all candidates in a pass of their own, independent of `next()`'s progress. Result order without `sort()` is **unspecified**. No `limit`-dependent read logic remains (ADR 0018 is superseded): a `findOne()` reads at most the first 64KiB window, a selective query over scattered candidates reads only their records. The snapshot invariant is unchanged.

### Sort (`src/search/sort.ts`)

- `parseSortSpec(spec)`: validates max 4 fields, direction must be `1` or `-1`.
- `compareDocuments(a, b, fields)`: iterates sort fields left-to-right, multiplies natural comparison by direction.
- `compareValues(a, b)`: missing/null/undefined/NaN → treated as minimum value (-1). Type ranks: boolean=1, number=2, string=3. Arrays and objects throw. Combined with direction: missing values appear **first** in ascending, **last** in descending.

### Query Planning (`src/indexes/index-manager.ts` — `plan`)

`IndexManager.plan(compiledQuery, primaryIndex)` extracts all `FieldPredicate` nodes from the compiled query tree and checks whether any registered index can answer them. If an index returns candidates, the planner picks the index with the fewest candidates (smallest result set). The full query is always re-evaluated against each candidate document as a residual filter.

`fieldPredicates()` only recurses into `and` nodes. It returns `[]` for `or` and `nor` nodes — disjunctive queries cannot be answered by a single index scan (would miss documents from unscanned branches).

### Query Compilation (`src/search/compile-query.ts`)

Supported query operators: `$eq` (implicit from bare value), `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`, `$nin`, `$exists`, `$type`, `$regex` (with `$options`), `$not`, `$and`, `$or`, `$nor`.

`$type` matches a field by its JSON type. The operand is a single type name or an array of names (matches if any). Accepted names: `null`, `boolean` (alias `bool`), `number`, `string`, `array`, `object` — `array`/`object`/`null` are kept distinct. A missing field never matches. Always evaluated in the residual pass (no index support).

Unsupported operators throw at compile time, including any `$`-prefixed top-level key other than `$and`/`$or`/`$nor` (`compileQuery(query, { allowUnknownOperators: true })` is reserved for partial filters read back from a file, which must keep opening).

**Dot notation** (`src/search/field-path.ts`, [ADR 0027](docs/adr/0027-dot-notation.md)): every reader of a field (evaluator, index keys, sort, distinct) and every update operator goes through this module — never read `document[field]` directly for a user-supplied name. A plain name keeps its fast path; a dotted one is split once (`FieldPredicate.path`, `SortField.path`, index constructor). A top-level key equal to the whole name wins over the path. `resolveFieldValues` may return several values (array of objects on the path): positive operators match if any value does, `$ne`/`$nin`/`$not` are negations (`evaluatePathOperator`). Updates (`readField`/`writeField`/`removeField`) designate one place, copy every container on the path, and throw rather than guess (scalar parent, array without a position, position past the end, `$`, `__proto__`). A `unique` index that depends on a path only warns about duplicates at open (`IndexManager.dependsOnFieldPath`), because versions up to 0.3.1 did not enforce it.

`$regex` accepts a pattern string (flags via `$options`), a `RegExp` instance (flags on the RegExp; mutually exclusive with `$options`), or a bare `RegExp` condition as shorthand. Allowed flags: `i`, `m`, `s`, `u` — `g` and `y` throw at compile time because they make `RegExp.test` stateful. Matches string values only; always evaluated in the residual pass (no index support).

`$not` validation: value must be a non-null, non-array object with at least one key. Empty object `{}` throws because `isOperatorObject({})` returns false (no `$`-keys), so the empty-key check (`Object.keys(value).length === 0`) is done explicitly before calling `compileFieldOperators`.

`CompiledQuery` is a union:
```ts
type CompiledQuery = AndPredicate | OrPredicate | NorPredicate | FieldPredicate
```

### Query Evaluation (`src/search/evaluate-query.ts`)

- `and`: every predicate must match.
- `or`: at least one predicate must match; empty array returns `false`.
- `nor`: no predicate must match; empty array returns `true`.
- `field`: evaluate all operators against the field value. When the stored value is an **array**, `$eq`/`$in`/`$gt`/`$gte`/`$lt`/`$lte` match if any element matches (`$eq`/`$in` also still match the whole array), `$ne`/`$nin` are their exact negations, each operator is evaluated independently, and elements are matched one level deep (`evaluateQueryOperator`). `$exists`/`$type`/`$regex` keep whole-value semantics. `evaluateFieldOperator` keeps the scalar semantics (used by `$pull` to test elements).
- `not`: negates the conjunction of its inner operators.
- `ne`: strict inequality.
- `gte` / `lte`: inclusive comparison using the same `compareValues` logic as sort.
- `nin`: every candidate must not equal the field value.
- `exists`: checks presence of the field in the document.
- `regex`: `RegExp.test` on string values only; non-strings and missing fields never match.

### Update Operators (`src/search/update-document.ts`)

Supported: `$set`, `$unset`, `$min`, `$max`, `$inc`, `$mul`, `$rename`, `$currentDate`, `$push`, `$addToSet`, `$pop`, `$pull`, `$pullAll`.
Unsupported operators throw. `_id` is immutable — `$set`, `$unset`, `$currentDate`, and `$rename` (as source or target) on `_id` all throw (enforced by `assertUpdateDoesNotMutateId` in `collection.ts`).

Semantics: `$inc`/`$mul`/`$min`/`$max` apply to a number field and `$push`/`$addToSet` to an array field; when the field is **missing** they create it, like MongoDB (`$inc`/`$min`/`$max` → the operand, `$mul` → `0`, `$push`/`$addToSet` → a one-element array). `null` is a value, not a missing field: it throws like any other wrong type. `$pop`, `$pull` and `$pullAll` still require an existing array field. `$rename` with a missing source is a no-op; an existing target is overwritten. `$currentDate`: `true` / `{ $type: "date" }` → ISO-8601 string, `{ $type: "timestamp" }` → epoch ms. `$pull` accepts a literal (deep equality) or a field operator expression (e.g. `{ $gte: 5 }`) evaluated per array element. `$pop` takes `1` (last) or `-1` (first); empty arrays are a no-op.

### Secondary Indexes (`src/indexes/`)

**`StringIndex`**: maps `string field value → Map<id, candidate>` (plus a reverse map `id → keys`). Indexes string values, and each distinct string element of an array field (multikey). Answers `$eq` and `$in` predicates only; range predicates fall through to full scan.

**`NumberIndex`**: maps `number field value → Map<id, candidate>` with a maintained sorted array for range queries. Skips non-finite numbers; indexes each distinct finite-number element of an array field (multikey). Answers `$eq`, `$in`, `$gt`, `$gte`, `$lt`, `$lte` predicates.

**An index only answers operands of its own type.** `scan()` returns `null` (planner falls back to a scan) when any `$eq`/`$in`/range operand is not a string (`StringIndex`) / finite number (`NumberIndex`) — such a value can match documents the index does not hold (a scalar of another type, an array containing it), so "no candidates" would be wrong. `tests/index-equivalence.test.ts` guards that creating an index never changes `find()` results.

**Several operators on a multikey document.** Each operator of a condition is evaluated on its own, so `{ $gt: 4, $lt: 6 }` matches `[3, 8]`; `NumberIndex.addMultikeyMatches` adds the documents with several keys that the single-key range scan cannot see.

**Multikey** is automatic (no option, no `idx1` change; `collectIndexKeys` in `index-keys.ts` does the fan-out, one level deep, de-duplicated). It is only sound because the query evaluator has MongoDB-style array semantics for every field (see Query Evaluation): any element matching satisfies `$eq`/`$in`/`$gt`/`$gte`/`$lt`/`$lte`, `$ne`/`$nin` are their negations. `SecondaryIndex.keysFor(document)` returns the keys a document is stored under (used by the unique checks); `unique` is per element.

**Partial indexes.** `createIndex(field, { type, partialFilterExpression })` (`partial-filter.ts`): the filter is validated (non-empty, JSON-serialisable — no `RegExp`/`undefined`), compiled, evaluated in `keysFor`, and persisted as an optional trailing JSON section of `idx1` (marker `0x01` + U29 length + JSON; non-partial records unchanged). `IndexManager.plan()` only considers a partial index when `isFilterImpliedBy(filter, query)`: each top-level conjunct of the filter must appear structurally in the query's top-level conjuncts (no semantic implication — a miss costs speed, never correctness). `unique` on a partial index constrains only matching documents. See [ADR 0020](docs/adr/0020-multikey-and-partial-indexes.md). `ne`, `nin`, `not`, `exists` return `null` (full scan fallback). `NumberRange` has four bounds: `minExclusive`, `minInclusive`, `maxExclusive`, `maxInclusive`.

Index definitions (field, type, `unique`, optional partial filter) are persisted in the log (`idx1`). Index contents are rebuilt from the log every time the database opens (secondary indexes are not checkpointed to disk yet).

**`InMemoryPrimaryIndex`**: handles `_id` equality and `$in` lookups (Map), and `$gt`/`$gte`/`$lt`/`$lte` ranges through a **sorted view** (candidates sorted by id, code-unit order) returned as a `CandidateRange` (`src/indexes/candidate-list.ts`: array reference + `[start, end)`, materialised only by `slice()`). Ranges are used only when every operand matches `/^[0-9a-f]*$/` (the evaluator compares strings with `localeCompare`, the view with `<`; they agree only on such strings — otherwise `scan()` returns `null`, i.e. a full scan). `$eq`/`$in` take precedence when combined with range operators. The view is lazy (built by the first range, dropped by `clear()`), maintained on every write once built (`push` for a greater id, binary search + `splice` for other inserts and deletes, in-place replacement for updates — candidates are immutable objects), and **copy-on-write**: `range()` marks the array shared, the next write clones it (`writableSorted()`), so a `CandidateRange` held by a cursor never changes. `snapshot()` still returns all `{ id, offset }` pairs (a copy) for full-collection scans — the view is deliberately not used as the planner fallback (it would make every write after any `find()` clone the array). `QueryIndex.scan()` and `QueryPlan.candidates` are `CandidateList` (`length` + `slice()`), satisfied by arrays and `CandidateRange`. See [ADR 0022](docs/adr/0022-id-ordered-view-and-id-pagination.md).

**Unique indexes.** `createIndex(field, { type, unique: true })` (default `unique: false`) turns a `StringIndex`/`NumberIndex` into a uniqueness constraint. Every `QueryIndex` implements `findOwner(document, excludeId?)` (the id currently holding the same value, if any) and `findDuplicate()` (scans the index's own contents for any value shared by more than one id). `IndexManager.assertUnique(document, excludeId?)` and `IndexManager.assertUniqueBatch(entries)` call `findOwner` across every `unique` index and throw on conflict; `assertUniqueBatch` additionally tracks values seen earlier in the same batch, since sibling documents in `insertMany`/`updateMany` are invisible to each other until the batch is applied. These are called from `PocketCollection` **before** `appendPutDocument` in `insertOne`, `insertMany`, `replaceOne`, `updateOne`, and `updateMany` — writes are append-only, so the check must happen ahead of the append, not after. `excludeId` is the document's own id for in-place writes (replace/update), so a document can keep its own value. Only values matching the index's own type participate (same guard as `add()`); a missing field or wrong-typed value never conflicts. Creating a `unique` index over a collection with pre-existing duplicates populates the index, detects the conflict via `findDuplicate()`, removes the index again, and throws — nothing is persisted. The `unique` flag itself is persisted in `idx1` (see Operation identifiers table below).

### Document Cache (`src/api/document-cache.ts`)

`DocumentCache` is an optional, per-collection, byte-bounded LRU of parsed "hot" documents. It is **disabled by default**: `PocketCollection` holds `cache: DocumentCache | null = null` and only instantiates the object on `enableCache(maxBytes)`, so a collection that never opts in pays only a single `null` check on the read/write paths (this is a hard requirement — caching must have no impact when off).

Entries are keyed by `_id` hex and stored as `{ document, offset, bytes }`:
- **Keyed by id** so a document stays cached across updates (the offset moves) and across compaction (ids/contents don't change). The cost is explicit invalidation on the write path.
- **Versioned by offset.** `get(id, offset)` returns a hit only when the stored offset matches the caller's expected offset. This preserves the cursor-snapshot invariant: a cursor reading from an older snapshot offset *misses* a newer cached entry and reads its own version from disk. After a write, the entry is refreshed with the new offset so steady-state reads hit again.
- **Ownership/cloning.** `set` takes ownership by reference (callers must not mutate afterwards — the write path builds fresh docs, the read path decodes fresh docs). `get` returns a `structuredClone`, preserving the contract that query results are independent, caller-owned objects. The clone-on-read is the cache's main cost and is outweighed by skipping the read + decode (see benchmarks).
- **Eviction.** LRU via `Map` insertion order; `get`/`set` re-insert to mark most-recently-used; the first key is least-recently-used. A document larger than the whole budget is not cached. Byte size is estimated by `estimateDocumentBytes` (`JSON.stringify(doc).length * 2`), overridable via `sizeOf`.

The cache is purely in-memory and never persisted — empty on every open, like secondary indexes.

**Integration in `PocketCollection`** (single chokepoints): `find()` passes the cache to the cursor; `applyPutDocument` (insert/replace/update) calls `cache.set(id, offset, doc)` to prime/refresh for free; `deletePrimaryIndexEntry` calls `cache.invalidate(id)`; `dropFromReplay` calls `cache.clear()`; `compact()` needs no cache action (ids/contents unchanged). Public methods: `enableCache(maxBytes)`, `disableCache()`, `cacheStats(): DocumentCacheStats | null`.

**Known limitations (deliberate, V1):** read windows are planned over all candidates, so a cached candidate is not decoded again but its bytes may still be part of a window read for its neighbours (a future change can plan windows over the *missing* candidates only); large scans populate the cache and can cause LRU scan pollution if the budget is smaller than the scan footprint; the cache is lazy only (no eager fully-resident mode — a budget larger than the collection does not pre-load at open).

### Compaction (`src/api/database.ts` — `compact`)

`compact()` rewrites the database file in a single forward pass:
1. Opens a temporary file alongside the database file.
2. Writes the file header.
3. For each live collection: writes its `ncl1` record, all its live documents (`put1` at new offsets), and any active secondary indexes (`idx1`).
4. Atomically replaces the original file with the temporary file (`renameSync`).
5. Reopens the storage on the new file, updates all primary index entries to the new offsets, and refreshes all secondary index contents.

Dead records (old `put1` versions, `del1`, `txnb`/`txnc`, `hol0`, dropped collections/indexes) are simply not written. The file shrinks to only live data.

### Document IDs

12-byte ObjectId layout (same schema as MongoDB ObjectId):
```
[4 bytes unix timestamp] [5 bytes process-random] [3 bytes counter]
```
Exposed as 24-character lowercase hex strings. When the user supplies `_id` on insert, it must match `/^[0-9a-f]{24}$/`.

### Public API (`src/index.ts`)

All exports are from `src/index.ts`:
```ts
export { open, pocketDb } from "./api/open.js";
export type {
  Collection, CreateIndexOptions, CreateIndexResult, Cursor, Database,
  DeleteManyResult, DeleteOneResult, DropIndexResult, DropResult,
  IndexInfo, InsertManyResult, InsertOneResult, OpenOptions, ReplaceOneResult, UpdateResult
} from "./api/types.js";
export type { SortDirection } from "./search/sort.js";
export type { DocumentCacheStats } from "./api/document-cache.js";
```

`pocketDb` is a convenience alias for `open()`. When its first argument is a `string` it is treated as `options.path`; the optional second argument accepts the same `OpenOptions` minus `path`. Both call sites are equivalent:
```ts
open({ path: "./data.pdb" })
pocketDb("./data.pdb")
```

`Collection` interface does **not** expose `id: Buffer` or `existsId()` — those are internal to `PocketCollection`. Tests that need the internal collection id (low-level storage tests) cast to `(collection as any).id`.

`Database` exposes `getCollections(): string[]` and `existsCollection(name): boolean` for introspection without side-effects (unlike `collection()` which creates on first access).

`Collection` exposes `getIndexes(): IndexInfo[]` (where `IndexInfo = { name: string; type: string; unique: boolean }`) and `existsIndex(name): boolean` for index introspection.

`Collection` exposes the hot-document cache controls `enableCache(maxBytes: number): void`, `disableCache(): void`, and `cacheStats(): DocumentCacheStats | null` (`null` when disabled). The cache is off by default; see the Document Cache section above. `DocumentCacheStats` is exported from the package root.

`Database.stats(): DatabaseStats` and `Collection.stats(): CollectionStats` report usage. The cheap fields — `sizeOnDisk` (from `FileStorage.size`, the in-memory `currentOffset`), `collectionCount`, `documentCount` (primary index `size`), `indexCount` — come straight from memory. The history fields — `operationCount`, `tombstoneCount`, `liveBytes`, `deadBytes` — require one forward scan of the log (`computeStorageStats` in `database.ts`), which reuses `shouldKeepOperation` for liveness so `deadBytes` is exactly what `compact()` would reclaim. Records of dropped collections count toward the global totals but are not attributed to any collection. Per-collection stats are produced by the same scan and injected into `PocketCollection` as a `storageStats` callback (no back-reference to the database). The invariant `sizeOnDisk === storage.dataStart + liveBytes + deadBytes` always holds (`dataStart` is `FILE_HEADER_BYTES` for a plain file).

### TypeScript Configuration

- **ESM only** (`"type": "module"`, `"module": "NodeNext"`). All internal imports must use `.js` extensions even for `.ts` source files.
- Strict mode enabled. `target: "ES2022"`.
- `outDir: "dist"`, only `src/**/*` is included — `tsc` infers `rootDir: "src"`, so the build is flat (`dist/index.js`, `dist/cjs/index.js`), no `dist/src/` nesting. Tests and benchmarks are never compiled.
- Tests use Node's built-in `node:test` runner and `node:assert/strict`, executed straight from `.ts` via `node --import tsx --test`. No external test framework, no build step.

## Key Invariants and Design Decisions

- **Writes are synchronous.** There is currently no async I/O, no write queue. This keeps the execution model simple for single-process embedded use.
- **No in-place updates.** Every write is an append. The primary index maps id → latest offset. The file only grows until compaction.
- **Cursors snapshot at creation.** `find()` captures the candidate list immediately; later mutations are invisible to that cursor.
- **Unsorted result order is unspecified.** The cursor reads its snapshot in file order (ADR 0021); tests and callers must use `sort()` when order matters.
- **No read is sized by the data.** Every multi-record read goes through windows bounded by `maxReadBytes` (replay, cursors, index backfill); only `readExact` handles arbitrary lengths, chunked per syscall.
- **Indexes narrow; documents filter.** Even with an index, the cursor always re-evaluates the full compiled query against each document read from disk. Indexes can only be used to reduce candidates, not to skip the document read.
- **Secondary indexes are in-memory only.** They are rebuilt from the log at startup, in one backfill pass per indexed collection after replay. Persisted index snapshots are planned for V2.
- **Batch methods are atomic on replay.** `insertMany`, `updateMany`, `deleteMany` wrap their records in `txnb`/`txnc`. If the process crashes mid-batch, the uncommitted records are ignored on next open.
- **Single process only.** A `.lock` file prevents concurrent opens from different processes. Multiple writers on the same file are not supported and will corrupt the database.
- **Sort is eager except on `_id`.** `sort()` reads all matching candidates before returning the first result, unless the first sort field is `_id` (streamed in id order, ADR 0022). Narrow the candidate set with an indexed query before sorting other fields.
- **`_id` keyset pagination is the supported way to walk a collection.** `find({ _id: { $gt: last } }).sort({ _id: 1 }).limit(n)`: O(log n + n) per page, exact under writes between pages.
- **Missing values sort at minimum.** `null`, `undefined`, and `NaN` rank below all typed values. With direction applied: first in ascending, last in descending.
- **The document cache is off by default and free when off.** No `DocumentCache` is instantiated until `enableCache()`; the read/write paths only pay a `null` check. It is keyed by id and versioned by offset, so it never violates cursor-snapshot semantics, and it stays correct across updates/deletes/compaction.
- **Unique constraints are checked before the append, never after.** Because writes cannot be rolled back once appended, `assertUnique`/`assertUniqueBatch` run against the fully-built document ahead of `appendPutDocument`. A rejected `insertMany`/`updateMany` batch writes nothing at all.
- **A torn trailing record is recovered automatically, not treated as corruption.** `open()`'s replay pass (`FileStorage.readOperations()`) discards an incomplete or CRC-invalid record only when it is the last one in the file — evidence of a crash mid-`appendOperation` — truncating back to the last valid record before continuing. `Database.recovered` reports whether this happened. A CRC mismatch on a record that is *not* the last one in the file still fails hard; see [ADR 0019](docs/adr/0019-torn-tail-recovery-on-open.md).

## Current Development Status

**V1 complete:**
- Collections, JSON documents, auto `_id`
- `insertOne` / `insertMany`, `findOne` / `find`, `updateOne` / `updateMany`, `deleteOne` / `deleteMany`
- Update operators: `$set`, `$unset`, `$inc`, `$mul`, `$min`, `$max`, `$rename`, `$currentDate`, `$push`, `$addToSet`, `$pop`, `$pull`, `$pullAll`
- Query operators: `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`, `$nin`, `$exists`, `$type`, `$regex`/`$options`, `$not`, `$and`, `$or`, `$nor`
- Secondary indexes: `StringIndex` (`$eq`, `$in`) and `NumberIndex` (`$eq`, `$in`, `$gt`, `$gte`, `$lt`, `$lte`), multikey over array fields (automatic) and partial (`partialFilterExpression`) — see [ADR 0020](docs/adr/0020-multikey-and-partial-indexes.md)
- Unique indexes: `createIndex(field, { type, unique: true })`, enforced on `insertOne`/`insertMany`/`replaceOne`/`updateOne`/`updateMany`
- Dot notation in queries, updates, `sort()`, `distinct()`, indexes and partial filters (ADR 0027)
- `count()` on cursor, `countDocuments()` on collection
- `distinct(field, query?, options?)` on collection (deep-equality dedup, configurable value-count limit, default 100)
- `sort()` on cursor (up to 4 fields, ascending/descending, stable missing-value semantics)
- `skip()` and `limit()` on cursor
- Manual compaction (`db.compact()`)
- Compacted copy to a new file (`db.cloneToFile(path, { overwrite? })`, ADR 0014): same `shouldKeepOperation` predicate as `compact()`, sequential `appendOperation` into a temporary file next to the destination, one `FileStorage.sync()`, then rename; refuses the source file (path/symlink/hard link) and a locked destination. Covered by `tests/clone.test.ts`; benchmarked by `benchmarks/clone.ts` (`bench:clone`) and `large-scale.ts --clone`
- Single-process file lock (`.lock` file with `pid:hostname` + in-process registry + stale detection)
- Optional at-rest encryption (`encryptionKey`, AES-256-GCM per record payload, ADR 0025)
- Bounded windowed reads (`WindowedRecordReader`) for multi-candidate scans and index rebuild/refresh — windows grow from 64KiB to `maxReadBytes` (open option, 8MiB), isolated records are read on their own; peak read memory independent of file size (see [ADR 0021](docs/adr/0021-bounded-windowed-reads.md), superseding ADR 0016 and 0018)
- `skip()` match-all fast path — O(1) instead of O(skipCount) document reads when the residual query is match-all
- Bounded-memory streaming replay (`readOperations()`, 8MiB sliding window) — `open()`/`stats()`/`compact()` peak memory no longer scales with file size (see [ADR 0017](docs/adr/0017-streaming-replay-buffer.md))
- `pocketDb(path, options?)` convenience alias for `open()`
- `Database.getCollections()` / `Database.existsCollection(name)`
- `Collection.getIndexes()` / `Collection.existsIndex(name)`
- `Database.stats()` / `Collection.stats()` (size on disk, document/operation/tombstone counts, reclaimable bytes)
- `Database.verify(options?)` and the `verify` open option: decode every live document (bounded windows, file order) and report — or, at open, fail on — documents whose record is unreadable, not a `put1`, undecodable, or whose `_id`/collection does not match the record (`PocketCollection.verifyLiveDocuments`; ADR 0024)
- Optional hot-document cache: `Collection.enableCache()` / `disableCache()` / `cacheStats()` (off by default, id-keyed + offset-versioned LRU)
- `durability: "strict" | "relaxed"` option in `OpenOptions` (fsync after every write vs. OS page cache)
- Automatic torn-tail recovery on `open()` (`Database.recovered`) — a crash mid-write no longer makes the database unopenable; see [ADR 0019](docs/adr/0019-torn-tail-recovery-on-open.md)
- Clean public API surface and TypeScript exports
- Benchmarks vs. SQLite (in-memory and file-backed), JSON file, lowdb, and LokiJS, plus a cache vs. no-cache `pocket-db` comparison
- Large-scale, real-data benchmark (`benchmarks/large-scale.ts`, `npm run bench:large`) — read-only by default; `--rebuild-indexes` opt-in measures index rebuild cost against a copy

**Next (V2), in priority order — see [ROADMAP.md](ROADMAP.md) for sources:** consistent string ordering (evaluator `localeCompare` vs sort `<`), index memory footprint, index-provided order for number-indexed sorts (ADR 0023, proposed), persisted index snapshots, cheaper replay (no payload copy), sorted `_id` view tuning (batch deletes), `$or`/`$nor` index support and index intersection, cache-aware read windows, automatic compaction, cursor tracking during `compact()`, mid-log corruption policy, lock PID-reuse detection, stable error codes. Proposed ADRs not implemented: 0014's `compact({ backup })` (`cloneToFile()` is implemented), 0015 (lock-free readonly sessions; only the single-read `readOperationAtOffset` is implemented), 0023.

**V3 planned:** compound indexes, projection cache, lightweight transactions, compression, multi-process access, optional native C engine.

## Test Patterns

All tests create a fresh temporary directory per test (using `mkdtempSync`) and clean up in `afterEach`. Database files use `.pdb` extension. Tests import directly from `src/` and run straight from `.ts` via `tsx` — no build step required before `npm test`.

When testing storage-layer behavior (e.g. crash recovery, transaction replay), tests manipulate `FileStorage` directly and re-open the database to verify replay semantics. These tests cast `(collection as any).id` to access the internal collection Buffer id needed to construct raw payloads.

`existsId()` was removed from the public `Collection` interface. Tests that previously used it now use `findOne({ _id }) !== null` (with the assertion made before `db.close()` since `findOne` reads from disk).

The hot-document cache is covered by `tests/document-cache.test.ts`: unit tests construct `DocumentCache` directly (imported from `src/api/document-cache.js`) to exercise offset versioning, LRU eviction, oversized-doc rejection, shrink-to-fit, and stats; integration tests go through `Collection.enableCache()` and assert priming on insert, hotness across updates, invalidation on delete, the cursor-snapshot invariant *with the cache enabled* (replace mid-cursor, still read the old version), and that mutating a returned document does not corrupt the cache. The benchmark adds a `pocket-db (relaxed-json-cache)` adapter (cache enabled via a `cache` token in the adapter mode) and a `findByIdHot (16)` case to compare against the non-cached adapter.

Multikey and partial indexes are covered by `tests/multikey-index.test.ts`, `tests/partial-index.test.ts` (including the planner's implication rule) and `tests/array-query-semantics.test.ts` (the evaluator), plus `tests/index-equivalence.test.ts`, a differential test asserting that creating any kind of index never changes `find()` results across mixed-type data. `idx1` payload round trips live in `tests/index-operation.test.ts`. The benchmark for these is `benchmarks/index-features.ts` (pocket-db only, like `unique`: the comparison adapters have no equivalent).

`_id` ranges and `sort({ _id })` are covered by `tests/id-pagination.test.ts`: sorted-view maintenance and copy-on-write (`InMemoryPrimaryIndex` unit tests), range results equal to the evaluator's for every bound combination (including operands outside `[0-9a-f]`, which must fall back to a scan), the cursor snapshot with a range, `sort({ _id: ±1 })` equal to the eager order with skip/limit/filters, a keyset page reading about `limit` documents, and a full keyset walk visiting each live document exactly once despite updates, deletes and inserts between pages. The cross-engine suite has a `pageById (50)` case (`Adapter.pageAfterId`) and `large-scale.ts` compares skip/limit and keyset pagination.

At-rest encryption is covered by `tests/encryption.test.ts`: `RecordCipher` unit tests (round trip, constant overhead, fresh nonces, AAD binding to offset/identifier, key check, salt tampering, peek), round trips through the public API (nothing readable on disk, BSON, passphrase and raw keys, stats invariant with the 64-byte header), key handling at open (missing/wrong key, key on a plain file, lock released), tamper detection (modified body detected on read/`verify()`, at open for indexed collections and non-document records, swapped records), header tampering caught by the key check, torn-tail recovery, uncommitted batches on an encrypted file (ADR 0026: crash cuts discarded from peeked `put1` identities, lone sealed `txnb`, rollback when an append throws), `compact()` and `cloneToFile()` encrypt/decrypt/rotate, and the storage-level readers. Benchmarked by `benchmarks/encryption.ts` (`bench:encryption`) and the `pocket-db (relaxed-json-enc)` adapter of the cross-engine suite.

The extended header is covered by the "extended file header (version 1)" block of `tests/file-header.test.ts`: plain files stay version 0, critical/ancillary classification, unknown ancillary extension skipped (records start at `dataStart`), unknown critical extension refused, corrupted extension / bad `dataStart` / truncated header rejected, ancillary extensions of an encrypted file authenticated by the key check.

Document verification is covered by `tests/verify.test.ts`: healthy report and per-collection counts, undecodable body and `_id` mismatch reported with collection/id/offset, superseded bad versions ignored (live documents only), `maxErrors` truncation, collection filter and argument errors, bounded reads, and `open({ verify: true })` failing on an unindexed collection while releasing the lock. `large-scale.ts` times `db.verify()`.

The end-of-replay backfill is covered by `tests/replay-index-backfill.test.ts`: index contents after a reopen must equal the contents maintained at runtime (index created before/after the documents, drop + re-create with another type, partial, multikey, dropped and re-created collection, after `compact()`), the backfill reads each live document once whatever the number of indexes, a unique conflict fails `open()` and releases the lock, and an undecodable document only fails `open()` in an indexed collection.

Windowed reads are covered by `tests/cursor-windowed-read.test.ts` (it wraps the collection's `FileStorage.readRawBytes`/`readOperationAtOffset` to assert bytes read: `findOne()` reads at most the first window, scattered selective queries read only their records, scan windows grow and stay within `maxReadBytes`, windows are read in ascending file order, index backfill and compaction refresh, `maxReadBytes` validation) and by the `createRecordReader` block of `tests/file-storage.test.ts` (gap rule, spilled records, records larger than `maxReadBytes`, out-of-order access). Tests must not rely on unsorted `find()` order: use `sort()` or compare sets.

Dot notation is covered by `tests/dot-notation.test.ts` (query and update rules, refused updates, no mutation of the source, literal keys, sort/distinct/unique/partial/compact through the API, and files written before 0.3.2) and by the `"o.f"` dataset of `tests/index-equivalence.test.ts`.

`tests/readme.test.ts` runs the introduction and "Quick start" examples of `README.md` word for word against `src/` (only the import is redirected). Keep both blocks complete, runnable scripts.

Unique indexes are covered by `tests/unique-index.test.ts`: creation-time checks (default non-unique, creating over empty/conflict-free/conflicting collections, type/missing-field exemptions, re-creating with a mismatched `unique` flag), write-path enforcement across `insertOne`/`insertMany`/`replaceOne`/`updateOne`/`updateMany` (including in-batch collisions and "keep my own value" cases), and persistence across reopen and `compact()`. The cross-engine benchmark suite (`benchmarks/`) was intentionally left untouched — `unique` is a pocket-db-only construct not shared by the comparison adapters (SQLite, lowdb, LokiJS, JSON-file), and the existing `BenchDocument` schema has no field that's naturally unique per document.
