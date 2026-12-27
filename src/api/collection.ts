import {
  IndexManager,
  InMemoryPrimaryIndex,
  type SecondaryIndexDefinition,
  type SecondaryIndexType
} from "../indexes/index.js";
import { compileQuery, parseFieldPath, resolveFieldValues, updateDocument, valuesEqual, type DocumentRecord, type DocumentValue, type Query, type UpdateExpression } from "../search/index.js";
import {
  CREATE_INDEX_OPERATION,
  DELETE_DOCUMENT_OPERATION,
  DROP_COLLECTION_OPERATION,
  DROP_INDEX_OPERATION,
  PUT_DOCUMENT_OPERATION
} from "../storage/constants.js";
import { assertObjectIdHex, createObjectId, objectIdFromHex } from "../storage/document-id.js";
import { decodePutDocumentPayload, encodeDeleteDocumentPayload, encodePutDocumentPayload } from "../storage/document-operation.js";
import type { DocumentEncoder } from "../storage/encoding/document-encoder.js";
import type { FileStorage } from "../storage/file-storage.js";
import { encodeCreateIndexPayload, encodeDropIndexPayload } from "../storage/index-operation.js";
import type { CreateIndexOperation } from "../storage/index-operation.js";
import { encodeDropCollectionPayload } from "../storage/collection-operation.js";
import { PocketCursor, sortCandidatesByOffset } from "./cursor.js";
import { DocumentCache, type DocumentCacheStats } from "./document-cache.js";
import type {
  Collection,
  Cursor,
  CreateIndexOptions,
  CollectionStats,
  CreateIndexResult,
  DeleteManyResult,
  DeleteOneResult,
  DistinctOptions,
  DropIndexResult,
  DropResult,
  IndexInfo,
  InsertManyResult,
  InsertOneResult,
  ReplaceOneResult,
  StorageStatsCore,
  UpdateResult
} from "./types.js";

/**
 * Default cap on the number of distinct values `distinct()` will collect
 * before throwing. Guards against unbounded memory growth when called on a
 * field that turns out to be high-cardinality (e.g. a free-text field or a
 * unique id by mistake). Override per call via `DistinctOptions.limit`.
 */
const DEFAULT_DISTINCT_LIMIT = 100;

export class PocketCollection implements Collection {
  private readonly primaryIndex = new InMemoryPrimaryIndex();
  private readonly indexManager = new IndexManager();
  private dropped = false;

  /**
   * Hot-document cache. `null` (the default) means caching is disabled: the
   * cache object is never even instantiated, so write/read paths only pay a
   * single `null` check. Activated lazily by {@link enableCache}.
   */
  private cache: DocumentCache | null = null;

  constructor(
    readonly id: Buffer,
    readonly name: string,
    private readonly storage: FileStorage,
    private readonly onDrop: () => void,
    private readonly encoder: DocumentEncoder,
    /**
     * Provides this collection's storage counters (operation/byte tallies) via
     * a single log scan owned by the database. Injected to avoid a back
     * reference to {@link PocketDatabase}.
     */
    private readonly storageStats: () => StorageStatsCore
  ) {}

  /** Number of live documents in the collection (O(1), in-memory). */
  get documentCount(): number {
    return this.primaryIndex.size;
  }

  get indexes(): readonly SecondaryIndexDefinition[] {
    return this.indexManager.definitions;
  }

  getIndexes(): IndexInfo[] {
    return this.indexManager.definitions.map((def) => {
      const info: IndexInfo = { name: def.field, type: def.type, unique: def.unique };

      if (def.partialFilterExpression !== undefined) {
        info.partialFilterExpression = def.partialFilterExpression;
      }

      return info;
    });
  }

  existsIndex(name: string): boolean {
    return this.indexManager.definitions.some((def) => def.field === name);
  }

  stats(): CollectionStats {
    this.assertNotDropped();
    const core = this.storageStats();

    return {
      name: this.name,
      documentCount: this.primaryIndex.size,
      indexCount: this.indexManager.definitions.length,
      operationCount: core.operationCount,
      tombstoneCount: core.tombstoneCount,
      liveBytes: core.liveBytes,
      deadBytes: core.deadBytes
    };
  }

  /**
   * Enables the hot-document cache, or resizes it if already enabled.
   *
   * Caching is **off by default**; this is the only way to turn it on. It trades
   * memory for read latency: repeatedly read documents are served from memory,
   * skipping the file read and payload decode. The cache is purely in-memory and
   * is not persisted — it starts empty on every `open()` and warms with traffic.
   *
   * @param maxBytes Approximate byte budget for resident documents (positive
   *                 integer). Least-recently-used documents are evicted once the
   *                 budget is exceeded.
   */
  enableCache(maxBytes: number): void {
    this.assertNotDropped();

    if (this.cache === null) {
      this.cache = new DocumentCache({ maxBytes });
      return;
    }

    this.cache.setMaxBytes(maxBytes);
  }

  /**
   * Disables the hot-document cache and frees all cached entries, returning the
   * collection to the zero-overhead default.
   */
  disableCache(): void {
    this.cache = null;
  }

  /**
   * Returns cache statistics (hit/miss/eviction counts, byte usage), or `null`
   * when caching is disabled.
   */
  cacheStats(): DocumentCacheStats | null {
    return this.cache?.stats() ?? null;
  }

  insertOne(document: Record<string, unknown>): InsertOneResult {
    this.assertNotDropped();
    const documentId = this.createDocumentId(document._id);
    const insertedId = documentId.toString("hex");
    const documentToStore = {
      ...document,
      _id: insertedId
    };

    this.indexManager.assertUnique(documentToStore as DocumentRecord);

    const offset = this.appendPutDocument(documentId, documentToStore);

    this.applyPutDocument(insertedId, offset, documentToStore);

    return {
      acknowledged: true,
      insertedId
    };
  }

  insertMany(documents: Record<string, unknown>[]): InsertManyResult {
    this.assertNotDropped();
    const preparedDocuments = documents.map((document) => this.prepareInsertedDocument(document));
    assertUniqueBatchIds(preparedDocuments.map((document) => document.id));
    this.indexManager.assertUniqueBatch(
      preparedDocuments.map((document) => ({ id: document.id, document: document.document as DocumentRecord }))
    );

    if (preparedDocuments.length === 0) {
      return {
        acknowledged: true,
        insertedCount: 0,
        insertedIds: []
      };
    }

    const offsets: number[] = [];

    this.storage.appendTransaction(() => {
      for (const document of preparedDocuments) {
        offsets.push(this.appendPutDocument(document.documentId, document.document));
      }
    });

    preparedDocuments.forEach((document, index) => {
      this.applyPutDocument(document.id, offsets[index], document.document);
    });

    const insertedIds = preparedDocuments.map((document) => document.id);

    return {
      acknowledged: true,
      insertedCount: insertedIds.length,
      insertedIds
    };
  }

  replaceOne(id: string, document: Record<string, unknown>): ReplaceOneResult;

  replaceOne(document: Record<string, unknown> & { _id: string }): ReplaceOneResult;

  replaceOne(
    idOrDocument: string | (Record<string, unknown> & { _id: string }),
    replacement?: Record<string, unknown>
  ): ReplaceOneResult {
    this.assertNotDropped();
    const id = typeof idOrDocument === "string" ? idOrDocument : idOrDocument._id;
    const document = typeof idOrDocument === "string" ? replacement : idOrDocument;

    if (!document) {
      throw new Error("Replacement document is required.");
    }

    if (!this.existsId(id)) {
      throw new Error(`Cannot replace document: unknown _id "${id}".`);
    }

    const documentId = objectIdFromHex(id);
    const documentToStore = {
      ...document,
      _id: id
    };

    this.indexManager.assertUnique(documentToStore as DocumentRecord, id);

    const offset = this.appendPutDocument(documentId, documentToStore);

    this.applyPutDocument(id, offset, documentToStore);

    return {
      acknowledged: true,
      matchedCount: 1,
      modifiedCount: 1
    };
  }

  updateOne(id: string, update: UpdateExpression): UpdateResult;

  updateOne(query: Query, update: UpdateExpression): UpdateResult;

  updateOne(idOrQuery: string | Query, update: UpdateExpression): UpdateResult {
    this.assertNotDropped();
    if (isEmptyUpdate(update)) {
      return {
        acknowledged: true,
        matchedCount: 0,
        modifiedCount: 0
      };
    }

    const document = typeof idOrQuery === "string" ? this.findOne({ _id: idOrQuery }) : this.findOne(idOrQuery);

    if (!document || typeof document._id !== "string") {
      return {
        acknowledged: true,
        matchedCount: 0,
        modifiedCount: 0
      };
    }

    this.appendUpdatedDocument(document, update);

    return {
      acknowledged: true,
      matchedCount: 1,
      modifiedCount: 1
    };
  }

  updateMany(query: Query, update: UpdateExpression): UpdateResult {
    this.assertNotDropped();
    if (isEmptyUpdate(update)) {
      return {
        acknowledged: true,
        matchedCount: 0,
        modifiedCount: 0
      };
    }

    const documents = this.find(query).toArray();
    const updates = documents
      .filter((document): document is Record<string, unknown> & { _id: string } => {
        return typeof document._id === "string" && this.existsId(document._id);
      })
      .map((document) => ({
        id: document._id,
        documentId: objectIdFromHex(document._id),
        document: this.buildUpdatedDocument(document, update)
      }));

    if (updates.length === 0) {
      return {
        acknowledged: true,
        matchedCount: 0,
        modifiedCount: 0
      };
    }

    this.indexManager.assertUniqueBatch(
      updates.map((entry) => ({ id: entry.id, document: entry.document as DocumentRecord }))
    );

    const offsets: number[] = [];

    this.storage.appendTransaction(() => {
      for (const entry of updates) {
        offsets.push(this.appendPutDocument(entry.documentId, entry.document));
      }
    });

    updates.forEach((entry, index) => {
      this.applyPutDocument(entry.id, offsets[index], entry.document);
    });

    return {
      acknowledged: true,
      matchedCount: updates.length,
      modifiedCount: updates.length
    };
  }

  find(query: Query = {}): Cursor {
    const compiledQuery = compileQuery(query);
    const plan = this.indexManager.plan(compiledQuery, this.primaryIndex);

    // The cursor reads its candidates in file order through bounded windows
    // (see `PocketCursor` and ADR 0021); nothing is read here.
    return new PocketCursor(
      this.storage,
      plan.residualQuery,
      plan.candidates,
      this.encoder,
      this.cache
    );
  }

  findOne(query: Query = {}): Record<string, unknown> | null {
    return this.find(query).limit(1).next();
  }

  countDocuments(query: Query = {}): number {
    return this.find(query).count();
  }

  /**
   * Returns the distinct values held by `field` across documents matching
   * `query` (default: all documents).
   *
   * Values are compared by deep equality — the same rule `$eq`/`$in` use
   * ({@link valuesEqual}: strict equality for primitives, JSON-structural
   * equality for arrays and objects) — so two documents with, say,
   * `{ tags: ["a"] }` and `{ tags: ["a"] }` contribute one distinct value,
   * while `{ tags: ["a"] }` and `{ tags: ["b"] }` contribute two. Documents
   * where `field` is missing do not contribute a value. A dotted path that
   * crosses an array of objects contributes the value of each object.
   *
   * Stops reading further documents and throws as soon as the number of
   * distinct values would exceed `options.limit` (default {@link
   * DEFAULT_DISTINCT_LIMIT}) — a safety guard against unbounded memory growth
   * when `field` turns out to be high-cardinality. Pass a higher `limit`
   * explicitly when more distinct values are legitimately expected.
   */
  distinct(field: string, query: Query = {}, options?: DistinctOptions): unknown[] {
    this.assertNotDropped();
    const limit = options?.limit ?? DEFAULT_DISTINCT_LIMIT;
    assertPositiveIntegerLimit(limit);

    const cursor = this.find(query);
    const path = parseFieldPath(field);
    const values: DocumentValue[] = [];

    for (let document = cursor.next(); document !== null; document = cursor.next()) {
      for (const value of resolveFieldValues(document as DocumentRecord, field, path) as DocumentValue[]) {
        if (values.some((existing) => valuesEqual(existing, value))) {
          continue;
        }

        if (values.length >= limit) {
          throw new Error(`Too many distinct values for field "${field}" (limit: ${limit}).`);
        }

        values.push(value);
      }
    }

    return values;
  }

  deleteOne(id: string): DeleteOneResult;

  deleteOne(query: Query): DeleteOneResult;

  deleteOne(idOrQuery: string | Query): DeleteOneResult {
    this.assertNotDropped();
    const id = typeof idOrQuery === "string" ? idOrQuery : this.findOne(idOrQuery)?._id;

    if (typeof id !== "string" || !this.existsId(id)) {
      return {
        acknowledged: true,
        deletedCount: 0
      };
    }

    this.appendDeleteDocument(id);

    return {
      acknowledged: true,
      deletedCount: 1
    };
  }

  deleteMany(query: Query = {}): DeleteManyResult {
    this.assertNotDropped();
    const ids = this.find(query)
      .toArray()
      .map((document) => document._id)
      .filter((id): id is string => typeof id === "string");

    const existingIds = ids.filter((id) => this.existsId(id));

    if (existingIds.length === 0) {
      return {
        acknowledged: true,
        deletedCount: 0
      };
    }

    this.storage.appendTransaction(() => {
      for (const id of existingIds) {
        this.appendDeleteDocumentRecord(id);
      }
    });

    for (const id of existingIds) {
      this.deletePrimaryIndexEntry(id);
    }

    return {
      acknowledged: true,
      deletedCount: existingIds.length
    };
  }

  drop(): DropResult {
    this.assertNotDropped();

    this.storage.appendOperation(
      DROP_COLLECTION_OPERATION,
      encodeDropCollectionPayload(this.id)
    );

    this.dropFromReplay();

    return { acknowledged: true };
  }

  dropIndex(field: string): DropIndexResult {
    this.assertNotDropped();

    if (!this.indexManager.hasIndex(field)) {
      throw new Error(`No index exists on field "${field}".`);
    }

    this.storage.appendOperation(
      DROP_INDEX_OPERATION,
      encodeDropIndexPayload({ collectionId: this.id, field })
    );

    this.indexManager.removeIndex(field);

    return { acknowledged: true, field };
  }

  createIndex(field: string, options: CreateIndexOptions): CreateIndexResult {
    this.assertNotDropped();
    const unique = options.unique ?? false;
    const alreadyExists = this.indexes.some((index) => index.field === field && index.type === options.type);
    const definition = this.createIndexInMemory(field, options.type, unique, options.partialFilterExpression);

    if (!alreadyExists) {
      this.storage.appendOperation(
        CREATE_INDEX_OPERATION,
        encodeCreateIndexPayload({
          collectionId: this.id,
          field: definition.field,
          type: definition.type,
          unique: definition.unique,
          partialFilterExpression: definition.partialFilterExpression
        })
      );
    }

    const result: CreateIndexResult = {
      acknowledged: true,
      field: definition.field,
      type: definition.type,
      unique: definition.unique
    };

    if (definition.partialFilterExpression !== undefined) {
      result.partialFilterExpression = definition.partialFilterExpression;
    }

    return result;
  }

  existsId(id: string): boolean {
    return this.primaryIndex.has(id);
  }

  /**
   * Points the primary index entry of `id` at `offset` (replay of a `put1`).
   * Secondary indexes are not touched: their contents are built by
   * {@link backfillIndexesAfterReplay} once replay is complete.
   */
  addPrimaryIndexEntry(id: string, offset: number): void {
    this.primaryIndex.set(id, offset);
  }

  deletePrimaryIndexEntry(id: string): void {
    this.primaryIndex.remove(id);
    this.indexManager.removeDocument(id);
    this.cache?.invalidate(id);
  }

  /**
   * Registers an index definition read from an `idx1` record during replay,
   * **without** populating it: index contents are built once, for every index
   * of the collection, by {@link backfillIndexesAfterReplay} at the end of
   * replay (ADR 0021, decision 3). Until then the index is empty, which is
   * safe because nothing reads index contents during replay.
   */
  createIndexFromReplay(
    field: string,
    type: SecondaryIndexType,
    unique: boolean,
    partialFilterExpression?: Query
  ): void {
    assertIndexField(field);

    if (
      this.indexManager.hasIndex(field) &&
      !this.indexManager.hasIndexDefinition(field, type, unique, partialFilterExpression)
    ) {
      // A later idx1 with a conflicting definition for a field that already
      // has a live index. The normal write path never appends one (it throws
      // before the append), so it can only come from a file compacted by
      // pocket-db <= 0.2.1, which kept every idx1 of a dropped-and-recreated
      // index but discarded the dropi between them. Replaying the discarded
      // drop lets such a file open with the last definition, which is what
      // the user had before compacting. Index contents are only built after
      // replay (backfillIndexesAfterReplay), so nothing else needs undoing.
      this.indexManager.removeIndex(field);
    }

    this.indexManager.createIndex(field, type, unique, partialFilterExpression);
  }

  /**
   * Builds the contents of every index of the collection in one pass, at the
   * end of replay: each live document is read (in file order, through bounded
   * windows) and decoded **once**, then added to all indexes. Then checks every
   * `unique` index for duplicates.
   *
   * The final contents depend only on the final live documents and the final
   * index definitions, so this gives the same result as populating each index
   * at its `idx1` record and maintaining it through later records.
   *
   * @throws Error if a `unique` index holds a duplicated value. That can only
   *   come from a file written outside the normal write path (writes are
   *   checked before the append, ADR 0007); `open()` fails, as before. An index
   *   that depends on dot notation only warns: versions up to 0.3.1 took its
   *   names literally and did not enforce it, so failing here would lock the
   *   user out of a valid file, and deleting would lose documents (ADR 0027).
   *
   * @param removeDuplicates Set when replay had to rebuild the log around an
   *   abandoned batch (ADR 0026). Sessions that did not see each other's writes
   *   may then have stored the same unique value. Instead of throwing, the most
   *   recent document is kept and the others are deleted (`del1` appended).
   * @returns Ids of the documents deleted by `removeDuplicates`.
   */
  backfillIndexesAfterReplay(removeDuplicates = false): string[] {
    const definitions = this.indexManager.definitions;

    const deletedIds: string[] = [];

    if (definitions.length === 0) {
      return deletedIds;
    }

    this.forEachLiveDocument((document, candidate) => {
      this.indexManager.addDocument(document, candidate);
    }, "Invalid index backfill candidate: expected a put document operation.");

    for (const definition of definitions) {
      if (!definition.unique) {
        continue;
      }

      if (this.indexManager.dependsOnFieldPath(definition.field)) {
        this.warnAboutDuplicate(definition.field);
        continue;
      }

      if (removeDuplicates) {
        deletedIds.push(...this.deleteOlderDuplicates(definition.field));
      }

      this.assertNoDuplicate(definition.field);
    }

    return deletedIds;
  }

  /** Logs a warning if the unique index on `field` holds a value shared by several documents. */
  private warnAboutDuplicate(field: string): void {
    const duplicateIds = this.indexManager.findDuplicate(field);

    if (duplicateIds) {
      console.warn(
        `pocket-db: documents ${duplicateIds.map((id) => `"${id}"`).join(", ")} of collection "${this.name}" share ` +
        `a value of the unique index on "${field}". Versions up to 0.3.1 did not support dot notation and did not ` +
        `enforce this index. New writes are checked; correct these documents to remove this warning.`
      );
    }
  }

  /**
   * For each value of the unique index on `field` shared by several documents,
   * keeps the most recently written one and deletes the others.
   * @returns The deleted ids.
   */
  private deleteOlderDuplicates(field: string): string[] {
    const deletedIds: string[] = [];

    for (
      let duplicates = this.indexManager.findDuplicate(field);
      duplicates;
      duplicates = this.indexManager.findDuplicate(field)
    ) {
      const newestFirst = [...duplicates].sort(
        (a, b) => this.primaryIndexOffsetFor(b)! - this.primaryIndexOffsetFor(a)!
      );

      for (const id of newestFirst.slice(1)) {
        this.appendDeleteDocument(id);
        deletedIds.push(id);
      }
    }

    return deletedIds;
  }

  dropFromReplay(): void {
    this.primaryIndex.clear();
    this.indexManager.clear();
    this.cache?.clear();
    this.dropped = true;
    this.onDrop();
  }

  dropIndexFromReplay(field: string): void {
    this.indexManager.removeIndex(field);
  }

  primaryIndexOffsetFor(id: string): number | undefined {
    return this.primaryIndex.get(id)?.offset;
  }

  updateDocumentOffset(id: string, newOffset: number): void {
    this.primaryIndex.set(id, newOffset);
  }

  hasIndex(field: string): boolean {
    return this.indexManager.hasIndex(field);
  }

  /**
   * Whether the live index on `operation.field` was created with exactly the
   * definition carried by this `idx1` record. See
   * `IndexManager.hasIndexDefinition` (used by compaction and storage stats).
   */
  hasIndexDefinition(operation: CreateIndexOperation): boolean {
    return this.indexManager.hasIndexDefinition(
      operation.field,
      operation.type,
      operation.unique,
      operation.partialFilterExpression as Query | undefined
    );
  }

  refreshIndexesAfterCompaction(): void {
    this.indexManager.clearAllIndexContents();

    this.forEachLiveDocument((document, candidate) => {
      this.indexManager.addDocument(document, candidate);
    }, "Invalid index refresh candidate: expected a put document operation.");
  }

  private assertNotDropped(): void {
    if (this.dropped) {
      throw new Error(`Collection "${this.name}" has been dropped.`);
    }
  }

  private createDocumentId(providedId: unknown): Buffer {
    if (providedId !== undefined) {
      if (typeof providedId !== "string") {
        throw new Error("Document _id must be a string when provided.");
      }

      assertObjectIdHex(providedId);

      if (this.existsId(providedId)) {
        throw new Error(`Cannot insert document: duplicate _id "${providedId}".`);
      }

      return objectIdFromHex(providedId);
    }

    let id = createObjectId();

    while (this.existsId(id.toString("hex"))) {
      id = createObjectId();
    }

    return id;
  }

  private prepareInsertedDocument(document: Record<string, unknown>): {
    id: string;
    documentId: Buffer;
    document: Record<string, unknown>;
  } {
    const documentId = this.createDocumentId(document._id);
    const id = documentId.toString("hex");

    return {
      id,
      documentId,
      document: {
        ...document,
        _id: id
      }
    };
  }

  private appendPutDocument(documentId: Buffer, document: Record<string, unknown>): number {
    return this.storage.appendOperation(
      PUT_DOCUMENT_OPERATION,
      encodePutDocumentPayload(
        { collectionId: this.id, documentId, document },
        this.encoder
      )
    );
  }

  private appendDeleteDocument(id: string): void {
    this.appendDeleteDocumentRecord(id);
    this.deletePrimaryIndexEntry(id);
  }

  private appendDeleteDocumentRecord(id: string): void {
    this.storage.appendOperation(
      DELETE_DOCUMENT_OPERATION,
      encodeDeleteDocumentPayload({
        collectionId: this.id,
        documentId: objectIdFromHex(id)
      })
    );
  }

  private appendUpdatedDocument(document: Record<string, unknown>, update: UpdateExpression): void {
    if (typeof document._id !== "string") {
      throw new Error("Cannot update document: missing string _id.");
    }

    assertUpdateDoesNotMutateId(update);

    const updatedDocument = this.buildUpdatedDocument(document, update);

    this.indexManager.assertUnique(updatedDocument as DocumentRecord, document._id);

    const offset = this.appendPutDocument(objectIdFromHex(document._id), updatedDocument);

    this.applyPutDocument(document._id, offset, updatedDocument);
  }

  private buildUpdatedDocument(document: Record<string, unknown>, update: UpdateExpression): Record<string, unknown> {
    if (typeof document._id !== "string") {
      throw new Error("Cannot update document: missing string _id.");
    }

    assertUpdateDoesNotMutateId(update);

    return {
      ...updateDocument(document as DocumentRecord, update),
      _id: document._id
    };
  }

  private applyPutDocument(id: string, offset: number, document: Record<string, unknown>): void {
    this.primaryIndex.set(id, offset);
    this.indexManager.updateDocument(document as DocumentRecord, { id, offset });
    // Refresh the cached version with the new offset so the document stays hot
    // across updates. The document is freshly built and never mutated after this
    // call, so the cache can safely take ownership by reference.
    this.cache?.set(id, offset, document);
  }

  private createIndexInMemory(
    field: string,
    type: SecondaryIndexType,
    unique: boolean,
    partialFilterExpression?: Query
  ): SecondaryIndexDefinition {
    assertIndexField(field);

    if (isQueryObject(partialFilterExpression)) {
      // Refuses unknown operators; the index itself accepts them, for old files.
      compileQuery(partialFilterExpression);
    }

    const isNewIndex = !this.indexManager.hasIndex(field);
    const definition = this.indexManager.createIndex(field, type, unique, partialFilterExpression);

    // An index that already existed (same definition) is already populated
    // and maintained by every write: nothing to backfill or check.
    if (!isNewIndex) {
      return definition;
    }

    this.rebuildIndex(definition);

    // Only a brand-new unique index can contain pre-existing duplicates — once
    // created, every subsequent write is checked by assertUnique/assertUniqueBatch,
    // so an index that already existed can never have drifted into conflict.
    if (unique) {
      try {
        this.assertNoDuplicate(field);
      } catch (error) {
        this.indexManager.removeIndex(field);
        throw error;
      }
    }

    return definition;
  }

  /**
   * Throws if the index on `field` holds a value shared by several documents.
   * @throws Error naming the field and the conflicting document ids.
   */
  private assertNoDuplicate(field: string): void {
    const duplicateIds = this.indexManager.findDuplicate(field);

    if (duplicateIds) {
      throw new Error(
        `Cannot create unique index on "${field}": documents ${duplicateIds.map((id) => `"${id}"`).join(", ")} ` +
        "share the same value."
      );
    }
  }

  /**
   * Backfills a newly created index (runtime `createIndex()`) from every
   * document currently in the collection. Only that index is fed: the other
   * indexes of the collection are already up to date.
   *
   * Reads the live documents in file order through bounded windows (see
   * `forEachLiveDocument`), so memory stays bounded by `maxReadBytes` however
   * large or scattered the collection is. Indexes replayed at `open()` are
   * populated by {@link backfillIndexesAfterReplay} instead.
   */
  private rebuildIndex(definition: SecondaryIndexDefinition): void {
    this.forEachLiveDocument((document, candidate) => {
      this.indexManager.addDocumentToIndex(definition.field, document, candidate);
    }, "Invalid index rebuild candidate: expected a put document operation.");
  }

  /** `true` when the collection has at least one secondary index. */
  hasIndexes(): boolean {
    return this.indexManager.definitions.length > 0;
  }

  /**
   * Reads and decodes every live document (file order, bounded windows) and
   * reports each one that fails: unreadable record (CRC), not a `put1`, body
   * the encoder cannot decode, or a decoded document whose `_id` or collection
   * does not match the record. Never throws for a bad document; `report` may
   * throw to stop early (the `verify` open option does).
   *
   * @param report Called with the document id, its record offset and a message.
   * @returns The number of live documents checked.
   */
  verifyLiveDocuments(report: (id: string, offset: number, message: string) => void): number {
    const candidates = sortCandidatesByOffset(this.primaryIndex.snapshot());

    if (candidates.length === 0) {
      return 0;
    }

    const reader = this.storage.createRecordReader(candidates.map((candidate) => candidate.offset));
    const collectionIdHex = this.id.toString("hex");

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      let message: string | null = null;

      try {
        const operation = reader.read(index);

        if (!operation.identifier.equals(PUT_DOCUMENT_OPERATION)) {
          message = `record is not a put document operation ("${operation.identifier.toString("latin1")}")`;
        } else {
          const decoded = decodePutDocumentPayload(operation.payload, this.encoder);

          if (decoded.collectionId.toString("hex") !== collectionIdHex) {
            message = "record belongs to another collection";
          } else if (decoded.documentIdHex !== candidate.id) {
            message = `record id "${decoded.documentIdHex}" does not match the primary index`;
          } else if (decoded.document._id !== candidate.id) {
            message = `document _id ${JSON.stringify(decoded.document._id)} does not match the record id`;
          }
        }
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }

      if (message !== null) {
        report(candidate.id, candidate.offset, message);
      }
    }

    return candidates.length;
  }

  /**
   * Calls `visit` once for every live document of the collection, decoded,
   * with its `{ id, offset }` candidate.
   *
   * Candidates are sorted by offset and read through the storage's windowed
   * reader (ADR 0021): nearby records share a read of at most `maxReadBytes`,
   * isolated records are read on their own. Visit order is file order.
   *
   * @param visit          Callback receiving each document and its candidate.
   * @param invalidMessage Error message thrown if an offset does not point to
   *                       a `put1` record (corrupt in-memory state).
   */
  private forEachLiveDocument(
    visit: (document: DocumentRecord, candidate: { id: string; offset: number }) => void,
    invalidMessage: string
  ): void {
    const candidates = sortCandidatesByOffset(this.primaryIndex.snapshot());

    if (candidates.length === 0) {
      return;
    }

    const reader = this.storage.createRecordReader(candidates.map((candidate) => candidate.offset));

    for (let index = 0; index < candidates.length; index += 1) {
      const operation = reader.read(index);

      if (!operation.identifier.equals(PUT_DOCUMENT_OPERATION)) {
        throw new Error(invalidMessage);
      }

      const document = decodePutDocumentPayload(operation.payload, this.encoder).document;
      const candidate = candidates[index];
      visit(document as DocumentRecord, { id: candidate.id, offset: candidate.offset });
    }
  }

}

function assertUpdateDoesNotMutateId(update: UpdateExpression): void {
  if (update.$unset && Object.hasOwn(update.$unset, "_id")) {
    throw new Error("Cannot update immutable field _id.");
  }

  if (update.$set && Object.hasOwn(update.$set, "_id")) {
    throw new Error("Cannot update immutable field _id.");
  }

  if (update.$currentDate && Object.hasOwn(update.$currentDate, "_id")) {
    throw new Error("Cannot update immutable field _id.");
  }

  if (update.$rename) {
    for (const [field, target] of Object.entries(update.$rename)) {
      if (field === "_id" || target === "_id") {
        throw new Error("Cannot update immutable field _id.");
      }
    }
  }
}

function assertUniqueBatchIds(ids: string[]): void {
  const seen = new Set<string>();

  for (const id of ids) {
    if (seen.has(id)) {
      throw new Error(`Cannot insert documents: duplicate _id "${id}" in batch.`);
    }

    seen.add(id);
  }
}

function isEmptyUpdate(update: UpdateExpression): boolean {
  return Object.keys(update).length === 0;
}

function isQueryObject(value: unknown): value is Query {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertIndexField(field: string): void {
  if (field.length === 0) {
    throw new Error("Index field cannot be empty.");
  }
}

function assertPositiveIntegerLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("distinct() limit must be a positive integer.");
  }
}
