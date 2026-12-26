import type { Query } from "../search/index.js";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, realpathSync, renameSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  decodeNewCollectionPayload,
  encodeNewCollectionPayload,
  type CollectionDefinition
} from "../storage/collection-operation.js";
import {
  CREATE_INDEX_OPERATION,
  DELETE_DOCUMENT_OPERATION,
  DROP_COLLECTION_OPERATION,
  DROP_INDEX_OPERATION,
  HOLE_OPERATION,
  NEW_COLLECTION_OPERATION,
  PUT_DOCUMENT_OPERATION,
  TRANSACTION_BEGIN_OPERATION,
  TRANSACTION_COMMIT_OPERATION
} from "../storage/constants.js";
import { decodeDeleteDocumentPayload, decodePutDocumentIdentity } from "../storage/document-operation.js";
import type { DocumentEncoder } from "../storage/encoding/document-encoder.js";
import type { FileLock } from "../storage/file-lock.js";
import { FileStorage, type StorageEncryption } from "../storage/file-storage.js";
import { assertEncryptionKey } from "../storage/encryption.js";
import { decodeCreateIndexPayload, decodeDropIndexPayload } from "../storage/index-operation.js";
import { decodeDropCollectionPayload } from "../storage/collection-operation.js";
import type { OperationRecord } from "../storage/operation-record.js";
import { PocketCollection } from "./collection.js";
import type {
  CloneOptions,
  CloneResult,
  Collection,
  CollectionVerifyResult,
  Database,
  DatabaseStats,
  StorageStatsCore,
  VerifyIssue,
  VerifyOptions,
  VerifyResult
} from "./types.js";

/** Default {@link VerifyOptions.maxErrors}. */
export const DEFAULT_VERIFY_MAX_ERRORS = 100;

/** Options of the `PocketDatabase` constructor, taken from `OpenOptions`. */
export interface DatabaseOpenOptions {
  /** See `OpenOptions.verify`. */
  verify?: boolean;
}

export class PocketDatabase implements Database {
  private readonly collectionsByName = new Map<string, PocketCollection>();
  private readonly collectionsById = new Map<string, PocketCollection>();
  private readonly collectionIds = new Set<string>();

  constructor(
    private readonly storage: FileStorage,
    private readonly lock: FileLock | undefined,
    private readonly encoder: DocumentEncoder,
    options: DatabaseOpenOptions = {}
  ) {
    this.loadCollections();

    if (options.verify) {
      this.verifyUnindexedCollectionsOrThrow();
    }

    if (this.storage.recovered) {
      // A previous process crashed mid-write: loadCollections() above found an
      // incomplete trailing record (ADR 0019) and/or a trailing batch without
      // its commit (ADR 0026), and truncated the file back to the last
      // complete write. This is a deliberate, operator-facing warning, not a
      // debug log — see docs/storage.md's Corruption Policy.
      console.warn(
        `pocket-db: recovered from an incomplete trailing write in "${this.storage.path}" ` +
        `(${this.storage.recoveredBytes} byte(s) discarded, most likely a crash mid-write). ` +
        `The file was truncated to its last complete write and opened normally.`
      );
    }
  }

  get recovered(): boolean {
    return this.storage.recovered;
  }

  get encrypted(): boolean {
    return this.storage.encrypted;
  }

  getCollections(): string[] {
    return Array.from(this.collectionsByName.keys());
  }

  get collections(): string[] {
    return Array.from(this.collectionsByName.keys());
  }

  existsCollection(name: string): boolean {
    return this.collectionsByName.has(name);
  }

  stats(): DatabaseStats {
    const { global } = this.computeStorageStats();

    let documentCount = 0;
    for (const collection of this.collectionsById.values()) {
      documentCount += collection.documentCount;
    }

    return {
      path: this.storage.path,
      sizeOnDisk: this.storage.size,
      collectionCount: this.collectionsByName.size,
      documentCount,
      operationCount: global.operationCount,
      tombstoneCount: global.tombstoneCount,
      liveBytes: global.liveBytes,
      deadBytes: global.deadBytes
    };
  }

  verify(options: VerifyOptions = {}): VerifyResult {
    const maxErrors = options.maxErrors ?? DEFAULT_VERIFY_MAX_ERRORS;

    if (!Number.isInteger(maxErrors) || maxErrors < 0) {
      throw new Error("verify: maxErrors must be a non-negative integer.");
    }

    const names = options.collections ?? Array.from(this.collectionsByName.keys());
    const targets = names.map((name) => {
      const collection = this.collectionsByName.get(name);

      if (!collection) {
        throw new Error(`verify: unknown collection "${name}".`);
      }

      return collection;
    });

    const errors: VerifyIssue[] = [];
    const collections: CollectionVerifyResult[] = [];
    let documentCount = 0;
    let errorCount = 0;

    for (const collection of targets) {
      let collectionErrors = 0;
      const checked = collection.verifyLiveDocuments((id, offset, message) => {
        collectionErrors += 1;

        if (errors.length < maxErrors) {
          errors.push({ collection: collection.name, id, offset, message });
        }
      });

      collections.push({ name: collection.name, documentCount: checked, errorCount: collectionErrors });
      documentCount += checked;
      errorCount += collectionErrors;
    }

    return {
      ok: errorCount === 0,
      documentCount,
      errorCount,
      errors,
      truncated: errorCount > errors.length,
      collections
    };
  }

  /**
   * `verify` open option: decodes the live documents of every collection
   * without indexes (indexed ones were just decoded by the index backfill) and
   * throws on the first invalid one, which fails `open()`.
   */
  private verifyUnindexedCollectionsOrThrow(): void {
    for (const collection of this.collectionsById.values()) {
      if (collection.hasIndexes()) {
        continue;
      }

      collection.verifyLiveDocuments((id, offset, message) => {
        throw new Error(
          `pocket-db: cannot open "${this.storage.path}": document "${id}" of collection ` +
          `"${collection.name}" (offset ${offset}) is invalid: ${message}`
        );
      });
    }
  }

  collection(name: string): Collection {
    const existing = this.collectionsByName.get(name);

    if (existing) {
      return existing;
    }

    const definition: CollectionDefinition = {
      id: this.createCollectionId(),
      name,
      indexes: []
    };

    this.storage.appendOperation(
      NEW_COLLECTION_OPERATION,
      encodeNewCollectionPayload(definition)
    );

    return this.registerCollection(definition);
  }

  compact(): void {
    // Liveness only needs put1 identities: on an encrypted file, skip the
    // full decryption of dead document versions (ADR 0025).
    const operations = this.storage.readOperations(undefined, { putIdentityOnly: true });
    let writeHead = this.storage.dataStart;

    for (const operation of operations) {
      const scanHead = operation.offset!;
      const byteLength = operation.byteLength!;

      if (this.shouldKeepOperation(operation)) {
        if (writeHead < scanHead) {
          // Copy the raw record bytes from their current position to writeHead.
          // writeHead <= scanHead is guaranteed by the forward pass, so we never
          // read from a position we have already overwritten.
          if (this.storage.encrypted) {
            // A sealed payload is bound to its offset (ADR 0025): seal the
            // plaintext again for the new offset. Same length, fresh nonce.
            // A put1 scanned identity-only is read (and authenticated) in
            // full first; it is still intact, since writeHead < scanHead.
            const payload = operation.identityOnly
              ? this.storage.readOperationAtOffset(scanHead).payload
              : operation.payload;
            this.storage.writeOperationAt(writeHead, operation.identifier, payload);
          } else {
            const rawBytes = this.storage.readRawBytes(scanHead, byteLength);
            this.storage.writeRawAt(writeHead, rawBytes);
          }

          // Update the primary index offset for moved documents.
          if (operation.identifier.equals(PUT_DOCUMENT_OPERATION)) {
            const { collectionId, documentIdHex } = decodePutDocumentIdentity(operation.payload);
            this.collectionsById.get(collectionId.toString("hex"))?.updateDocumentOffset(documentIdHex, writeHead);
          }
        }

        writeHead += byteLength;
      }
    }

    this.storage.truncateTo(writeHead);

    // Secondary indexes store {id, offset} candidates. After primary offsets
    // changed, repopulate them from the (now-correct) primary index.
    for (const collection of this.collectionsById.values()) {
      collection.refreshIndexesAfterCompaction();
    }
  }

  cloneToFile(destinationPath: string, options: CloneOptions = {}): CloneResult {
    const destination = resolve(destinationPath);
    this.assertCloneDestination(destination, options.overwrite ?? false);

    // Written next to the destination (same directory, so the final rename is
    // atomic on the same filesystem) under a unique name nobody else uses.
    const temporaryPath = join(
      dirname(destination),
      `.${basename(destination)}.clone-${randomBytes(6).toString("hex")}.tmp`
    );
    // Same serialization format as the source: payloads are copied as-is,
    // never decoded and re-encoded (ADR 0014, "No format conversion"). On an
    // encrypted source they are decrypted by `readOperations()` and sealed
    // again by the target for their new offsets (ADR 0025).
    const target = FileStorage.open(
      temporaryPath,
      "relaxed",
      this.storage.serializationFormat,
      this.storage.maxReadBytes,
      this.cloneEncryption(options)
    );
    let operationCount = 0;
    let closed = false;

    try {
      for (const operation of this.storage.readOperations()) {
        if (this.shouldKeepOperation(operation)) {
          target.appendOperation(operation.identifier, operation.payload);
          operationCount += 1;
        }
      }

      // One fsync for the whole clone, independent of the source's durability:
      // a clone is taken for backup/export, where the caller expects it to be
      // on disk once this returns.
      target.sync();
      const sizeOnDisk = target.size;
      target.close();
      closed = true;

      // Checked again right before the rename: the destination may have
      // appeared while the clone was being written.
      this.assertCloneDestination(destination, options.overwrite ?? false);
      renameSync(temporaryPath, destination);
      syncDirectory(dirname(destination));

      return { path: destination, sizeOnDisk, operationCount };
    } catch (error) {
      if (!closed) {
        target.close();
      }

      unlinkSync(temporaryPath);
      throw error;
    }
  }

  /**
   * Encryption of a {@link cloneToFile} target from `options.encryptionKey`:
   * `undefined` keeps the source's (same key and salt, no key derivation),
   * `null` writes a plain copy, a key writes a copy encrypted with that key
   * (new salt) — which also encrypts a plain database or rotates the key.
   */
  private cloneEncryption(options: CloneOptions): StorageEncryption | undefined {
    if (options.encryptionKey === undefined) {
      return this.storage.cipher === null ? undefined : { cipher: this.storage.cipher };
    }

    if (options.encryptionKey === null) {
      return undefined;
    }

    return { key: assertEncryptionKey(options.encryptionKey) };
  }

  close(): void {
    this.storage.close();
    this.lock?.release();
  }

  /**
   * Refuses a {@link cloneToFile} destination that is the source file itself
   * (by path, symlink or hard link — even with `overwrite`, that would replace
   * the live database), a file currently opened by pocket-db (its `.lock`
   * exists), or an existing file when `overwrite` is not set.
   */
  private assertCloneDestination(destination: string, overwrite: boolean): void {
    const source = resolve(this.storage.path);

    if (destination === source) {
      throw new Error(`cloneToFile: destination "${destination}" is the source database file.`);
    }

    if (existsSync(`${destination}.lock`)) {
      throw new Error(`cloneToFile: destination "${destination}" is opened by pocket-db (a .lock file exists).`);
    }

    if (!existsSync(destination)) {
      return;
    }

    const destinationStat = statSync(destination);
    const sourceStat = statSync(source);

    if (
      realpathSync(destination) === realpathSync(source) ||
      (destinationStat.dev === sourceStat.dev && destinationStat.ino === sourceStat.ino)
    ) {
      throw new Error(`cloneToFile: destination "${destination}" is the source database file.`);
    }

    if (!overwrite) {
      throw new Error(`cloneToFile: destination "${destination}" already exists (pass { overwrite: true } to replace it).`);
    }
  }

  private shouldKeepOperation(operation: OperationRecord): boolean {
    const id = operation.identifier;

    // These operations are already fully applied in memory; no need to replay
    // them on a fresh open of the compacted file.
    if (id.equals(HOLE_OPERATION)) return false;
    if (id.equals(DELETE_DOCUMENT_OPERATION)) return false;
    if (id.equals(DROP_COLLECTION_OPERATION)) return false;
    if (id.equals(DROP_INDEX_OPERATION)) return false;
    if (id.equals(TRANSACTION_BEGIN_OPERATION)) return false;
    if (id.equals(TRANSACTION_COMMIT_OPERATION)) return false;

    if (id.equals(NEW_COLLECTION_OPERATION)) {
      const definition = decodeNewCollectionPayload(operation.payload);
      return this.collectionsById.has(definition.id.toString("hex"));
    }

    if (id.equals(CREATE_INDEX_OPERATION)) {
      const indexOp = decodeCreateIndexPayload(operation.payload);
      const collection = this.collectionsById.get(indexOp.collectionId.toString("hex"));
      // Keep only records matching the live definition: a field whose index
      // was dropped and recreated differently has several idx1 records, and
      // the dropi between them is discarded below (see hasIndexDefinition).
      return collection !== undefined && collection.hasIndexDefinition(indexOp);
    }

    if (id.equals(PUT_DOCUMENT_OPERATION)) {
      const docOp = decodePutDocumentIdentity(operation.payload);
      const collection = this.collectionsById.get(docOp.collectionId.toString("hex"));
      if (!collection) return false;
      // Keep only the version whose offset matches what the primary index points to.
      return collection.primaryIndexOffsetFor(docOp.documentIdHex) === operation.offset;
    }

    // Unknown identifiers: keep to avoid silently losing data.
    return true;
  }

  /**
   * Single forward scan of the operation log that tallies record counts and
   * byte usage, both globally and per live collection.
   *
   * Liveness reuses {@link shouldKeepOperation} — exactly the predicate that
   * drives {@link compact} — so `deadBytes` is precisely the space a compaction
   * would reclaim. Records belonging to dropped collections still count toward
   * the global totals but are not attributed to any (now-absent) collection.
   */
  private computeStorageStats(): { global: StorageStatsCore; byCollection: Map<string, StorageStatsCore> } {
    const global = createEmptyStatsCore();
    const byCollection = new Map<string, StorageStatsCore>();

    for (const operation of this.storage.readOperations(undefined, { putIdentityOnly: true })) {
      const byteLength = operation.byteLength ?? 0;
      const live = this.shouldKeepOperation(operation);

      accumulate(global, live, byteLength);

      const collectionIdHex = this.operationCollectionIdHex(operation);
      if (collectionIdHex !== null && this.collectionsById.has(collectionIdHex)) {
        let core = byCollection.get(collectionIdHex);
        if (!core) {
          core = createEmptyStatsCore();
          byCollection.set(collectionIdHex, core);
        }
        accumulate(core, live, byteLength);
      }
    }

    return { global, byCollection };
  }

  private collectionStorageStats(collectionIdHex: string): StorageStatsCore {
    return this.computeStorageStats().byCollection.get(collectionIdHex) ?? createEmptyStatsCore();
  }

  /**
   * Extracts the owning collection id (hex) of an operation, or `null` for
   * database-level records (transaction boundaries, holes, unknown ids).
   *
   * For `put1`/`del1` the collection id is the first 4 payload bytes, so this
   * avoids decoding the document body.
   */
  private operationCollectionIdHex(operation: OperationRecord): string | null {
    const id = operation.identifier;

    if (id.equals(PUT_DOCUMENT_OPERATION) || id.equals(DELETE_DOCUMENT_OPERATION)) {
      return operation.payload.subarray(0, 4).toString("hex");
    }

    if (id.equals(NEW_COLLECTION_OPERATION)) {
      return decodeNewCollectionPayload(operation.payload).id.toString("hex");
    }

    if (id.equals(DROP_COLLECTION_OPERATION)) {
      return decodeDropCollectionPayload(operation.payload).toString("hex");
    }

    if (id.equals(CREATE_INDEX_OPERATION)) {
      return decodeCreateIndexPayload(operation.payload).collectionId.toString("hex");
    }

    if (id.equals(DROP_INDEX_OPERATION)) {
      return decodeDropIndexPayload(operation.payload).collectionId.toString("hex");
    }

    return null;
  }

  /**
   * Replays the log to rebuild in-memory state (ADR 0003), then builds index
   * contents.
   *
   * During the replay pass, `put1` records only update primary indexes (their
   * documents are not decoded) and `idx1` records only register definitions.
   * Once the whole log has been replayed, every collection that has indexes
   * reads its live documents once, in file order, and feeds all its indexes
   * (ADR 0021, decision 3): one decode per live document, whatever the number
   * of indexes, and none for superseded versions or unindexed collections.
   */
  private loadCollections(): void {
    const abandonedBatchFound = this.replayLog();

    for (const collection of this.collectionsById.values()) {
      const deletedIds = collection.backfillIndexesAfterReplay(abandonedBatchFound);

      if (deletedIds.length > 0) {
        console.warn(
          `pocket-db: deleted ${deletedIds.length} older document(s) of collection "${collection.name}" in ` +
          `"${this.storage.path}" that shared a unique value with a later one, after an uncommitted batch: ` +
          `${deletedIds.join(", ")}.`
        );
      }
    }
  }

  /**
   * Applies every record of the log in order. The records of a batch are
   * staged from its `txnb` and applied at its `txnc`.
   *
   * A `txnb` without a `txnc` is an abandoned batch (crash, or write error).
   * It must not stay open, because records appended later would be staged with
   * it and never applied (ADR 0026):
   *
   * - At the end of the log, with nothing after it, the file is truncated back
   *   to the `txnb`. This is the only case for files written by this version.
   * - Otherwise a version up to 0.2.1 appended later writes after it. Records from
   *   the first one that cannot belong to the batch are applied; earlier ones
   *   are skipped, because they cannot be told apart from the batch. The file
   *   is left as it is: every open finds the same limit, until `compact()`
   *   removes the skipped records.
   *
   * @returns `true` if an abandoned batch is still in the log (second case).
   */
  private replayLog(): boolean {
    let transaction: OpenTransaction | null = null;
    let abandonedBatchFound = false;

    // Replay only decodes put1 identities: on an encrypted file they are
    // peeked without a full decryption; bodies are authenticated when read
    // (index backfill, queries, verify) — ADR 0025.
    for (const operation of this.storage.readOperations(undefined, { putIdentityOnly: true })) {
      if (operation.identifier.equals(TRANSACTION_BEGIN_OPERATION)) {
        const beginOffset: number = operation.offset!;
        let discardOffset = beginOffset;

        if (transaction !== null) {
          // The writer never nests batches: the previous one was abandoned.
          abandonedBatchFound = true;

          if (this.applyRecordsAfterAbandonedBatch(transaction) === 0) {
            // Truncating only the new batch would leave the previous one open
            // at the end of the file: they have to go together.
            discardOffset = transaction.discardOffset;
          }
        }

        transaction = { beginOffset, discardOffset, operations: [] };
        continue;
      }

      if (operation.identifier.equals(TRANSACTION_COMMIT_OPERATION)) {
        if (transaction === null) {
          throw new Error("Invalid transaction operation: commit without begin.");
        }

        for (const transactionOperation of transaction.operations) {
          this.applyOperation(transactionOperation, abandonedBatchFound);
        }

        transaction = null;
        continue;
      }

      if (transaction !== null) {
        transaction.operations.push(operation);
        continue;
      }

      this.applyOperation(operation, abandonedBatchFound);
    }

    if (transaction !== null) {
      if (countBatchOperations(transaction.operations) === transaction.operations.length) {
        this.storage.discardUncommittedTail(transaction.discardOffset);
      } else {
        this.applyRecordsAfterAbandonedBatch(transaction);
        abandonedBatchFound = true;
      }
    }

    return abandonedBatchFound;
  }

  /**
   * Skips the records of an abandoned batch and applies the ones that were
   * certainly written after it (see {@link countBatchOperations}).
   * @returns The number of records applied.
   */
  private applyRecordsAfterAbandonedBatch({ beginOffset, operations }: OpenTransaction): number {
    const batchLength = countBatchOperations(operations);

    for (const operation of operations.slice(batchLength)) {
      this.applyOperation(operation, true);
    }

    console.warn(
      `pocket-db: skipped an uncommitted batch in "${this.storage.path}" (offset ${beginOffset}, ` +
      `${batchLength} record(s)), most likely a crash during insertMany, updateMany or deleteMany. ` +
      `Later writes were kept where they could be identified. Run compact() to remove it.`
    );

    return operations.length - batchLength;
  }

  /**
   * Applies one record to the in-memory state.
   *
   * @param afterAbandonedBatch Ignore a record whose collection (or dropped
   *   index) does not exist instead of throwing. Sessions that did not see each
   *   other's writes may both have dropped the same collection or index.
   */
  private applyOperation(operation: OperationRecord, afterAbandonedBatch = false): void {
    if (afterAbandonedBatch && !operation.identifier.equals(NEW_COLLECTION_OPERATION)) {
      const collectionIdHex = this.operationCollectionIdHex(operation);

      if (collectionIdHex !== null && !this.collectionsById.has(collectionIdHex)) {
        return;
      }
    }

    if (operation.identifier.equals(NEW_COLLECTION_OPERATION)) {
      this.registerCollection(decodeNewCollectionPayload(operation.payload));
      return;
    }

    if (operation.identifier.equals(PUT_DOCUMENT_OPERATION)) {
      // Identity only: the document body is not decoded during replay. Index
      // contents are built in one pass at the end (see `loadCollections`).
      const documentOperation = decodePutDocumentIdentity(operation.payload);
      const collection = this.collectionsById.get(documentOperation.collectionId.toString("hex"));

      if (!collection) {
        throw new Error("Invalid put document operation: unknown collection identifier.");
      }

      collection.addPrimaryIndexEntry(documentOperation.documentIdHex, operation.offset ?? 0);
      return;
    }

    if (operation.identifier.equals(CREATE_INDEX_OPERATION)) {
      const indexOperation = decodeCreateIndexPayload(operation.payload);
      const collection = this.collectionsById.get(indexOperation.collectionId.toString("hex"));

      if (!collection) {
        throw new Error("Invalid create index operation: unknown collection identifier.");
      }

      collection.createIndexFromReplay(
        indexOperation.field,
        indexOperation.type,
        indexOperation.unique,
        indexOperation.partialFilterExpression as Query | undefined
      );
      return;
    }

    if (operation.identifier.equals(DELETE_DOCUMENT_OPERATION)) {
      const documentOperation = decodeDeleteDocumentPayload(operation.payload);
      const collection = this.collectionsById.get(documentOperation.collectionId.toString("hex"));

      if (!collection) {
        throw new Error("Invalid delete document operation: unknown collection identifier.");
      }

      collection.deletePrimaryIndexEntry(documentOperation.documentIdHex);
      return;
    }

    if (operation.identifier.equals(DROP_COLLECTION_OPERATION)) {
      const collectionId = decodeDropCollectionPayload(operation.payload);
      const collection = this.collectionsById.get(collectionId.toString("hex"));

      if (!collection) {
        throw new Error("Invalid drop collection operation: unknown collection identifier.");
      }

      collection.dropFromReplay();
      return;
    }

    if (operation.identifier.equals(DROP_INDEX_OPERATION)) {
      const { collectionId, field } = decodeDropIndexPayload(operation.payload);
      const collection = this.collectionsById.get(collectionId.toString("hex"));

      if (!collection) {
        throw new Error("Invalid drop index operation: unknown collection identifier.");
      }

      if (afterAbandonedBatch && !collection.hasIndex(field)) {
        return;
      }

      collection.dropIndexFromReplay(field);
      return;
    }

    if (operation.identifier.equals(HOLE_OPERATION)) {
      return;
    }

    throw new Error(`Unsupported operation identifier: ${operation.identifier.toString("utf8")}.`);
  }

  private registerCollection(definition: CollectionDefinition): PocketCollection {
    const idHex = definition.id.toString("hex");

    const onDrop = (): void => {
      this.collectionsByName.delete(definition.name);
      this.collectionsById.delete(idHex);
      this.collectionIds.delete(idHex);
    };

    const collection = new PocketCollection(
      definition.id,
      definition.name,
      this.storage,
      onDrop,
      this.encoder,
      () => this.collectionStorageStats(idHex)
    );

    this.collectionsByName.set(collection.name, collection);
    this.collectionsById.set(idHex, collection);
    this.collectionIds.add(idHex);

    return collection;
  }

  private createCollectionId(): Buffer {
    let id = randomBytes(4);

    while (this.collectionIds.has(id.toString("hex"))) {
      id = randomBytes(4);
    }

    return id;
  }
}

/** A batch whose `txnb` has been replayed and whose `txnc` has not been seen yet. */
interface OpenTransaction {
  /** File offset of the `txnb` record. */
  beginOffset: number;
  /**
   * Where to truncate the file if this batch turns out to be the uncommitted
   * end of the log: `beginOffset`, or the `txnb` of an earlier abandoned batch
   * when nothing but abandoned batches separates the two.
   */
  discardOffset: number;
  /** Records staged since the `txnb`, in log order. */
  operations: OperationRecord[];
}

/**
 * Number of leading `operations` that can belong to one batch.
 *
 * `insertMany`, `updateMany` and `deleteMany` only write records of a single
 * kind (`put1` or `del1`), for a single collection, with at most one record per
 * document. The first record that breaks one of these rules was therefore
 * written after the batch was abandoned.
 */
function countBatchOperations(operations: OperationRecord[]): number {
  const first = operations[0];

  if (
    first === undefined ||
    !(first.identifier.equals(PUT_DOCUMENT_OPERATION) || first.identifier.equals(DELETE_DOCUMENT_OPERATION))
  ) {
    return 0;
  }

  // put1 and del1 payloads both start with the collection id (4 bytes),
  // followed by the document id (12 bytes).
  const collectionId = first.payload.subarray(0, 4);
  const documentIds = new Set<string>();

  for (const [index, { identifier, payload }] of operations.entries()) {
    const documentId = payload.toString("hex", 4, 16);

    if (
      !identifier.equals(first.identifier) ||
      !payload.subarray(0, 4).equals(collectionId) ||
      documentIds.has(documentId)
    ) {
      return index;
    }

    documentIds.add(documentId);
  }

  return operations.length;
}

function createEmptyStatsCore(): StorageStatsCore {
  return { operationCount: 0, tombstoneCount: 0, liveBytes: 0, deadBytes: 0 };
}

/** Folds one record into a {@link StorageStatsCore} accumulator. */
function accumulate(core: StorageStatsCore, live: boolean, byteLength: number): void {
  core.operationCount += 1;

  if (live) {
    core.liveBytes += byteLength;
  } else {
    core.deadBytes += byteLength;
    core.tombstoneCount += 1;
  }
}

/**
 * Best-effort `fsync` of a directory, so a rename into it survives a crash.
 * Not supported on Windows (opening a directory fails there) and on some
 * filesystems; the clone itself is already fsynced, so failures are ignored.
 */
function syncDirectory(directory: string): void {
  if (process.platform === "win32") {
    return;
  }

  let fd: number | undefined;

  try {
    fd = openSync(directory, "r");
    fsyncSync(fd);
  } catch {
    // Ignored, see above.
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}
