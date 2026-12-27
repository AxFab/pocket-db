import type { Query, UpdateExpression } from "../search/index.js";
import type { SecondaryIndexDefinition, SecondaryIndexType } from "../indexes/index.js";
import type { DocumentCacheStats } from "./document-cache.js";
import { DurabilityMode } from "../types.js";
import type { EncryptionKey } from "../storage/encryption.js";

export type { EncryptionKey };

/** Serialization format used for document payloads in the storage file. */
export type SerializationFormat = "json" | "bson" | "amf3";

export interface OpenOptions {
  /**
   * Path to the database file.
   *
   * The default keeps the first API call intentionally small while the storage
   * layer is still experimental.
   */
  path?: string;

  /**
   * Controls fsync behaviour after every write operation.
   *
   * - `"strict"` — calls `fsync` after each `appendOperation`, guaranteeing
   *   that the kernel has flushed the data to durable storage before the write
   *   call returns. Safest option; incurs one extra syscall per write.
   * - `"relaxed"` (default) — skips `fsync`. Writes reach the OS page cache
   *   but may be lost on a power failure or OS crash before the cache is
   *   flushed. Faster; suitable when data loss on hard crash is acceptable.
   */
  durability?: DurabilityMode;

  /**
   * Serialization format to use when creating a **new** database file.
   *
   * - `"json"` (default) — documents are stored as UTF-8 JSON.
   * - `"bson"` — documents are stored as BSON (Binary JSON), using a minimal
   *   subset: double, string, document, array, boolean, null, int32, int64.
   *
   * When opening an **existing** file the format is read from the file header
   * and this option is ignored.
   */
  serialization?: SerializationFormat;

  /**
   * Upper bound, in bytes, of a single read from the database file
   * (default 8MiB).
   *
   * Every read that covers several records goes through windows of at most
   * this size: the replay pass at `open()`, query scans (`find()`, `count()`,
   * `sort()`, `distinct()`), index backfill (`createIndex()`, index refresh
   * after `compact()`). Query windows start at 64KiB (or this value, if
   * smaller) and double up to this bound, so a query that stops early reads
   * little. Peak read memory is about this value plus the largest document,
   * whatever the size of the file.
   *
   * Lower it on memory-constrained hosts; raise it when seeks are expensive
   * (spinning disks, network storage). A single document larger than this
   * bound is still read whole. Must be a positive integer.
   *
   * See [ADR 0021](../../docs/adr/0021-bounded-windowed-reads.md).
   */
  maxReadBytes?: number;

  /**
   * Decode, at `open()`, every live document of the collections that have no
   * index, and fail the open on the first one that cannot be decoded
   * (default `false`).
   *
   * `open()` checks the CRC of every record, and decodes the live documents of
   * indexed collections to build their indexes, but does not decode documents
   * of unindexed collections: a malformed document body there is otherwise
   * detected only when it is read. This option restores a full check at the
   * cost of one decode per live document. See {@link Database.verify} for an
   * on-demand check that returns a report, and
   * [ADR 0024](../../docs/adr/0024-document-verification.md).
   */
  verify?: boolean;

  /**
   * Encrypts the database at rest (AES-256-GCM per record, ADR 0025).
   *
   * - `string` — a passphrase, stretched with scrypt (N=2^17, r=8, p=1) with a
   *   random salt stored in the file header. Costs about 0.1–0.5 s and
   *   128 MiB of memory once per `open()`, by design.
   * - `Uint8Array` / `Buffer` of exactly 32 bytes — a raw high-entropy key
   *   (OS keychain, KMS, `crypto.randomBytes(32)`), expanded with HKDF-SHA256:
   *   no key-stretching cost at open.
   *
   * When the file does not exist it is created encrypted. An existing
   * encrypted file cannot be opened without the key (and a wrong key fails
   * `open()` with "invalid encryption key"); passing a key for an existing
   * **plain** file throws — use `cloneToFile(path, { encryptionKey })` to
   * write an encrypted copy.
   *
   * Encrypted: document bodies and ids, collection names, index definitions.
   * Left in clear: record types, sizes and order (so the file size and write
   * pattern), see the ADR. There is no key recovery: losing the key loses
   * the data.
   */
  encryptionKey?: EncryptionKey;
}

/** Options of {@link Database.verify}. */
export interface VerifyOptions {
  /** Collections to check (default: all). An unknown name throws. */
  collections?: string[];
  /**
   * Maximum number of issues listed in {@link VerifyResult.errors}
   * (default 100). Every issue is still counted in `errorCount`.
   */
  maxErrors?: number;
}

/** A document that failed verification. */
export interface VerifyIssue {
  /** Collection name. */
  collection: string;
  /** Document id (hex). */
  id: string;
  /** File offset of the document's live record. */
  offset: number;
  /** What failed: CRC, record type, decoding, or identity mismatch. */
  message: string;
}

/** Per-collection part of a {@link VerifyResult}. */
export interface CollectionVerifyResult {
  name: string;
  /** Live documents checked. */
  documentCount: number;
  /** Documents that failed verification. */
  errorCount: number;
}

/** Result of {@link Database.verify}. */
export interface VerifyResult {
  /** `true` when no document failed. */
  ok: boolean;
  /** Live documents checked, all collections together. */
  documentCount: number;
  /** Documents that failed, all collections together. */
  errorCount: number;
  /** The first `maxErrors` issues, in collection then file order. */
  errors: VerifyIssue[];
  /** `true` when `errorCount` exceeds the number of listed `errors`. */
  truncated: boolean;
  collections: CollectionVerifyResult[];
}

/**
 * Byte and record counters shared by {@link DatabaseStats} and
 * {@link CollectionStats}. Produced by a single forward scan of the operation
 * log. `liveBytes + deadBytes` covers every record (the file header, with
 * its extensions on an extended-header file, is not counted here).
 */
/** Options of {@link Database.cloneToFile}. */
export interface CloneOptions {
  /**
   * Replace `destinationPath` when it already exists. Default `false`: a
   * clone never silently clobbers an existing file. Even with `true`, the
   * source database file itself and a destination currently opened by
   * pocket-db (a `<destinationPath>.lock` file exists) are always refused.
   */
  overwrite?: boolean;

  /**
   * Encryption of the clone (ADR 0025):
   *
   * - omitted (default) — same as the source: an encrypted source gives a
   *   copy encrypted with the same key, a plain source a plain copy;
   * - a key — the copy is encrypted with this key (new random salt): encrypts
   *   a plain database, or rotates the key of an encrypted one;
   * - `null` — the copy is written in clear (decrypts an encrypted database).
   *
   * Every record of the clone is sealed again with a fresh nonce for its new
   * offset. See {@link OpenOptions.encryptionKey} for the accepted keys.
   */
  encryptionKey?: EncryptionKey | null;
}

/** Summary returned by {@link Database.cloneToFile}. */
export interface CloneResult {
  /** Absolute path of the written clone. */
  path: string;
  /** Size of the clone on disk in bytes (file header + every kept record). */
  sizeOnDisk: number;
  /** Number of operation records written to the clone. */
  operationCount: number;
}

export interface StorageStatsCore {
  /** Number of operation records in scope (live + dead). */
  operationCount: number;
  /** Number of dead records a `compact()` would discard. */
  tombstoneCount: number;
  /** Bytes occupied by records `compact()` would keep. */
  liveBytes: number;
  /** Bytes occupied by dead records — the space a `compact()` would reclaim. */
  deadBytes: number;
}

/** Snapshot of database-wide usage returned by {@link Database.stats}. */
export interface DatabaseStats extends StorageStatsCore {
  /** Absolute path of the database file. */
  path: string;
  /** Total size of the file on disk in bytes (file header + every record). */
  sizeOnDisk: number;
  /** Number of live collections. */
  collectionCount: number;
  /** Total number of live documents across all collections. */
  documentCount: number;
}

/** Snapshot of a single collection's usage returned by {@link Collection.stats}. */
export interface CollectionStats extends StorageStatsCore {
  /** Collection name. */
  name: string;
  /** Number of live documents. */
  documentCount: number;
  /** Number of secondary indexes defined on the collection. */
  indexCount: number;
}

export interface Database {
  collection(name: string): Collection;

  /**
   * Returns the names of all collections currently registered in the database.
   */
  getCollections(): string[];

  /**
   * Returns `true` if a collection with the given name exists.
   */
  existsCollection(name: string): boolean;

  /**
   * `true` if `open()` discovered and discarded an incomplete or corrupt
   * trailing record, or a trailing `insertMany`/`updateMany`/`deleteMany` that
   * was never committed — evidence that a previous process crashed mid-write.
   * When this happens the file is truncated back to its last complete write
   * and opened normally. `false`
   * on a clean open, including every open after the one that performed the
   * recovery. See `docs/storage.md`'s Corruption Policy and
   * [ADR 0019](https://github.com/AxFab/pocket-db/blob/main/docs/adr/0019-torn-tail-recovery-on-open.md)
   * and [ADR 0026](https://github.com/AxFab/pocket-db/blob/main/docs/adr/0026-uncommitted-batch-recovery.md).
   */
  readonly recovered: boolean;

  /**
   * `true` when the database file is encrypted at rest (opened with
   * `encryptionKey`). See {@link OpenOptions.encryptionKey} and ADR 0025.
   */
  readonly encrypted: boolean;

  /**
   * Returns database-wide usage statistics: file size, live document count,
   * total/dead operation counts, and the number of bytes a {@link compact}
   * would reclaim.
   *
   * The cheap fields (size on disk, document and collection counts) come from
   * in-memory state; the operation/byte counters require a single forward scan
   * of the log (one bulk read, comparable to opening the database). Intended as
   * an occasional introspection call, not a hot path.
   */
  stats(): DatabaseStats;

  /**
   * Checks that every live document of the selected collections (all by
   * default) can be read and decoded: valid record CRC, `put1` record, a body
   * the encoder can decode, and a decoded `_id` / collection matching the
   * record. Documents are read in file order through bounded windows
   * (`maxReadBytes`); superseded versions are not read.
   *
   * Never throws for a bad document: failures are returned in the report.
   * Throws only for an unknown collection name or an invalid `maxErrors`.
   * Cost: one read and decode of every live document checked. See
   * [ADR 0024](../../docs/adr/0024-document-verification.md).
   */
  verify(options?: VerifyOptions): VerifyResult;

  /**
   * Rewrites the database file in a single forward pass, discarding dead
   * records (deleted/updated documents, dropped collections, dropped indexes,
   * transaction boundaries). Updates all in-memory primary indexes to point to
   * the new offsets and refreshes secondary indexes.
   */
  compact(): void;

  /**
   * Writes an independent, compacted copy of the database to a new file:
   * every record a {@link compact} would keep, in log order, and nothing
   * else. The source file, its offsets and its in-memory indexes are never
   * touched, so — unlike `compact()` — this is safe with open cursors and can
   * be called at any time (backup, export, handing a copy to another process).
   *
   * The copy keeps the source's serialization format. It is written to a
   * temporary file next to `destinationPath`, fsynced once (whatever the
   * source's `durability`), then renamed into place: `destinationPath` never
   * holds a partial clone, and on error the temporary file is removed. The
   * clone is a plain `.pdb` file; open it with `pocketDb()` like any other.
   *
   * Cost: one forward read of the source log (like `stats()`) plus one write
   * of the live data. Disk usage grows by the live data size.
   *
   * @throws Error if `destinationPath` is the source file, is currently opened
   *   by pocket-db (`<destinationPath>.lock` exists), or already exists and
   *   `options.overwrite` is not `true`.
   *
   * See [ADR 0014](../../docs/adr/0014-clone-to-new-file.md).
   */
  cloneToFile(destinationPath: string, options?: CloneOptions): CloneResult;

  /**
   * Closes the database handle.
   *
   * The current implementation only owns a file descriptor. Future storage
   * engines may flush pending writes or release native resources here.
   */
  close(): void;
}

/** Descriptor returned by {@link Collection.getIndexes}. */
export interface IndexInfo {
  /** The indexed field name. */
  name: string;
  /** Index type: `"string"` or `"number"`. */
  type: string;
  /** Whether the index rejects writes that would duplicate an existing value. */
  unique: boolean;
  /**
   * The filter the index was created with, when it is a partial index (only
   * documents matching it are indexed). Absent for an ordinary index.
   */
  partialFilterExpression?: Query;
}

export interface Collection {
  readonly name: string;
  readonly indexes: readonly SecondaryIndexDefinition[];

  /**
   * Returns a list of all secondary indexes defined on this collection.
   */
  getIndexes(): IndexInfo[];

  /**
   * Returns `true` if a secondary index on `name` exists.
   */
  existsIndex(name: string): boolean;

  /**
   * Returns usage statistics scoped to this collection: live document count,
   * index count, and the number of (live and dead) operation records and bytes
   * attributed to it.
   *
   * Like {@link Database.stats}, the byte/record counters require a single
   * forward scan of the log.
   */
  stats(): CollectionStats;

  /**
   * Enables the hot-document cache (off by default), or resizes an already
   * enabled cache. Trades memory for read latency: repeatedly read documents are
   * served from memory, skipping the file read and payload decode.
   *
   * @param maxBytes Approximate byte budget for resident documents (positive
   *                 integer). Least-recently-used documents are evicted when the
   *                 budget is exceeded.
   */
  enableCache(maxBytes: number): void;

  /**
   * Disables the hot-document cache and frees all cached entries, returning the
   * collection to its zero-overhead default.
   */
  disableCache(): void;

  /**
   * Returns hot-document cache statistics (hits, misses, evictions, byte usage),
   * or `null` when caching is disabled.
   */
  cacheStats(): DocumentCacheStats | null;

  insertOne(document: Record<string, unknown>): InsertOneResult;

  insertMany(documents: Record<string, unknown>[]): InsertManyResult;

  replaceOne(id: string, document: Record<string, unknown>): ReplaceOneResult;

  replaceOne(document: Record<string, unknown> & { _id: string }): ReplaceOneResult;

  /** Updates one document. Field names of `update` may use dot notation (`"address.city"`). */
  updateOne(id: string, update: UpdateExpression): UpdateResult;

  updateOne(query: Record<string, unknown>, update: UpdateExpression): UpdateResult;

  updateMany(query: Record<string, unknown>, update: UpdateExpression): UpdateResult;

  /** Creates an index on `field`, a top-level or nested field (`"address.city"`). */
  createIndex(field: string, options: CreateIndexOptions): CreateIndexResult;

  /** Finds documents. Field names may use dot notation (`{ "address.city": "Paris" }`). */
  find(query?: Record<string, unknown>): Cursor;

  findOne(query?: Record<string, unknown>): Record<string, unknown> | null;

  /**
   * Returns the number of documents that match `query` (default: all documents).
   *
   * Equivalent to `collection.find(query).count()`.
   */
  countDocuments(query?: Record<string, unknown>): number;

  /**
   * Returns the distinct values held by `field` across documents matching
   * `query` (default: all documents).
   *
   * Values are compared by deep equality — the same rule `$eq`/`$in` use:
   * strict equality for primitives, JSON-structural equality for arrays and
   * objects. Two documents whose `field` holds the same array/object content
   * contribute one distinct value; different content contributes separate
   * values. Documents where `field` is missing do not contribute a value.
   *
   * Throws once the number of distinct values would exceed `options.limit`
   * (default `100`) — a safety guard against unbounded memory growth on a
   * high-cardinality field. Pass a higher `limit` when more distinct values
   * are legitimately expected.
   */
  distinct(field: string, query?: Record<string, unknown>, options?: DistinctOptions): unknown[];

  deleteOne(id: string): DeleteOneResult;

  deleteOne(query: Record<string, unknown>): DeleteOneResult;

  deleteMany(query?: Record<string, unknown>): DeleteManyResult;

  drop(): DropResult;

  dropIndex(field: string): DropIndexResult;
}

/**
 * Iterates the documents matching a query.
 *
 * **Order:** without `sort()`, the order in which documents are returned is
 * unspecified (documents are currently read in file order, which changes when
 * a document is updated). Use `sort()` whenever order matters. Match-all
 * `skip()`/`limit()` pages are slices of the cursor's snapshot (stable under
 * updates); filtered pages are only stable if nothing is written between them.
 */
export interface Cursor {
  next(): Record<string, unknown> | null;

  toArray(): Record<string, unknown>[];

  /**
   * Returns the total number of documents that match the cursor's query,
   * scanning from the beginning of the candidate set.
   *
   * Does NOT respect `skip` or `limit` (use those for pagination slices;
   * use `count` for the total result size before slicing). Does not consume
   * or advance the cursor.
   */
  count(): number;

  /**
   * Specifies the sort order for the cursor results.
   *
   * `spec` is a map of field names (dot notation allowed) to direction: `1` for ascending, `-1`
   * for descending. Fields are applied left-to-right as a tie-breaker chain.
   * Maximum of 4 sort fields.
   *
   * Supported field types: boolean, number, string (including `_id`).
   * Missing values (null, undefined, NaN) sort first in ascending order and
   * last in descending order.
   *
   * **Note:** sort triggers a full scan of all matching candidates before the
   * first result is returned. Prefer indexed queries to narrow the candidate
   * set when sorting over large collections.
   */
  sort(spec: Record<string, 1 | -1>): Cursor;

  limit(count: number): Cursor;

  skip(count: number): Cursor;
}

export interface InsertOneResult {
  acknowledged: true;
  insertedId: string;
}

export interface InsertManyResult {
  acknowledged: true;
  insertedCount: number;
  insertedIds: string[];
}

export interface ReplaceOneResult {
  acknowledged: true;
  matchedCount: 1;
  modifiedCount: 1;
}

export interface UpdateResult {
  acknowledged: true;
  matchedCount: number;
  modifiedCount: number;
}

export interface DeleteOneResult {
  acknowledged: true;
  deletedCount: 0 | 1;
}

export interface DeleteManyResult {
  acknowledged: true;
  deletedCount: number;
}

export interface CreateIndexOptions {
  type: SecondaryIndexType;
  /**
   * When `true`, the index rejects any insert, replace, or update that would
   * give two documents the same value for this field. Checked on every write
   * before it is appended to the log (writes cannot be rolled back after the
   * fact). Defaults to `false`.
   *
   * Only fields matching the index's own type participate in the constraint —
   * exactly the values the index would otherwise store (see {@link
   * CreateIndexOptions.type}). A missing field or a field of a different type
   * never conflicts.
   */
  unique?: boolean;
  /**
   * Makes this a **partial index**: only documents matching this filter are
   * indexed. Useful to keep an index small (e.g. skip `{ status: "archived" }`)
   * and, combined with `unique`, to scope a uniqueness constraint to a subset
   * of documents (e.g. unique `email` among non-deleted users).
   *
   * Any query accepted by `find()` is allowed, with one restriction: it is
   * persisted as JSON, so it cannot contain `RegExp` instances — use
   * `{ $regex: "pattern", $options: "i" }`. Must not be empty.
   *
   * The planner only uses a partial index for a query that is guaranteed to
   * match the filter: the query must itself contain every condition of the
   * filter (same field, same operator, same operand, at the top level or inside
   * a top-level `$and`). Other queries ignore the index and use another index or
   * a full scan; results never depend on whether the index is used.
   *
   * Creating the same index again with a different filter throws.
   *
   * ```ts
   * users.createIndex("email", {
   *   type: "string",
   *   unique: true,
   *   partialFilterExpression: { deletedAt: { $exists: false } }
   * });
   * users.find({ email: "a@b.c", deletedAt: { $exists: false } }); // uses the index
   * ```
   */
  partialFilterExpression?: Query;
}

export interface CreateIndexResult {
  acknowledged: true;
  field: string;
  type: SecondaryIndexType;
  unique: boolean;
  /** Echo of {@link CreateIndexOptions.partialFilterExpression}, when one was given. */
  partialFilterExpression?: Query;
}

export interface DistinctOptions {
  /**
   * Maximum number of distinct values `distinct()` will collect before
   * throwing. Guards against unbounded memory growth when the field turns
   * out to be high-cardinality. Defaults to `100`.
   */
  limit?: number;
}

export interface DropResult {
  acknowledged: true;
}

export interface DropIndexResult {
  acknowledged: true;
  field: string;
}
