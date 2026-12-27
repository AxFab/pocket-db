import {
  parseFieldPath,
  resolveFieldValues,
  type CompiledQuery,
  type DocumentRecord,
  type FieldPredicate,
  type Query
} from "../search/index.js";
import { NumberIndex } from "./number-index.js";
import { isFilterImpliedBy, partialFiltersEqual, usesFieldPath } from "./partial-filter.js";
import { StringIndex } from "./string-index.js";
import type {
  CandidateList,
  IndexCandidate,
  IndexDefinition,
  PrimaryIndex,
  QueryIndex,
  QueryPlan,
  SecondaryIndex,
  SecondaryIndexDefinition,
  SecondaryIndexType
} from "./types.js";

export class IndexManager {
  private readonly indexesByField = new Map<string, SecondaryIndex>();

  get definitions(): SecondaryIndexDefinition[] {
    return Array.from(this.indexesByField.values()).map((index) => index.definition);
  }

  /**
   * Registers a secondary index on `field`, or returns the existing one when it
   * was created with the same type, `unique` flag and partial filter.
   *
   * @param partialFilterExpression When given, only documents matching it are
   *   indexed (and, for a `unique` index, constrained). Validated and compiled
   *   by the index; see `compilePartialFilter`.
   * @throws if an index already exists on `field` with a different type,
   *   `unique` flag or partial filter.
   */
  createIndex(
    field: string,
    type: SecondaryIndexType,
    unique = false,
    partialFilterExpression?: Query
  ): SecondaryIndexDefinition {
    if (type !== "string" && type !== "number") {
      throw new Error(`Unsupported index type: ${type}.`);
    }

    const existing = this.indexesByField.get(field);

    if (existing) {
      if (existing.definition.type !== type) {
        throw new Error(`Index already exists on "${field}" with type "${existing.definition.type}".`);
      }

      if (existing.definition.unique !== unique) {
        throw new Error(
          `Index already exists on "${field}" with unique=${existing.definition.unique}.`
        );
      }

      // Compare against the new index's own (JSON-normalised) expression, not
      // the raw argument, so equivalent spellings are not reported as a conflict.
      const requested = this.buildIndex(field, type, unique, partialFilterExpression);

      if (!partialFiltersEqual(existing.definition.partialFilterExpression, requested.definition.partialFilterExpression)) {
        throw new Error(
          existing.definition.partialFilterExpression === undefined
            ? `Index already exists on "${field}" without a partialFilterExpression.`
            : `Index already exists on "${field}" with a different partialFilterExpression.`
        );
      }

      return existing.definition;
    }

    const index = this.buildIndex(field, type, unique, partialFilterExpression);
    this.indexesByField.set(field, index);

    return index.definition;
  }

  private buildIndex(
    field: string,
    type: SecondaryIndexType,
    unique: boolean,
    partialFilterExpression?: Query
  ): SecondaryIndex {
    return type === "string"
      ? new StringIndex(field, unique, partialFilterExpression)
      : new NumberIndex(field, unique, partialFilterExpression);
  }

  /**
   * Throws if `document` would duplicate a value already held by another
   * document on any `unique` index. Must be called with the fully-built
   * document, before appending its `put1` record — writes are append-only, so
   * there is no way to roll back after the fact.
   *
   * @param excludeId The document's own id, when this is an in-place write
   *                  (replace/update) rather than a brand-new insert. Lets a
   *                  document keep its own existing value without tripping the
   *                  constraint against itself.
   *
   * On a multikey index every element of an array field is a separate value,
   * and on a partial index only documents matching the filter are constrained
   * (both handled by the index's `findOwner`).
   */
  assertUnique(document: DocumentRecord, excludeId?: string): void {
    for (const index of this.indexesByField.values()) {
      if (!index.definition.unique) {
        continue;
      }

      const owner = index.findOwner(document, excludeId);

      if (owner !== undefined) {
        throw new Error(
          `Cannot write document: value ${describeFieldValue(document, index.definition.field)} for unique index ` +
          `"${index.definition.field}" is already used by document "${owner}".`
        );
      }
    }
  }

  /**
   * Same as {@link assertUnique}, but for a batch of documents written
   * together (`insertMany`/`updateMany`) that are not yet reflected in the
   * index. In addition to checking each document against the current index
   * contents, this also detects two documents in the same batch colliding
   * with each other, since neither would be visible to the other via
   * `findOwner` until after the batch is applied.
   *
   * Each entry's own id is used as its `excludeId`, so `updateMany` entries
   * may keep their own existing value; for `insertMany` entries (new ids) this
   * is a no-op since the id cannot already own anything.
   */
  assertUniqueBatch(entries: { id: string; document: DocumentRecord }[]): void {
    for (const index of this.indexesByField.values()) {
      if (!index.definition.unique) {
        continue;
      }

      const seenInBatch = new Map<string | number, string>();

      for (const entry of entries) {
        // Keys this document would be indexed under: none when it is skipped
        // (wrong type, or excluded by a partial filter), several for an array.
        const keys = index.keysFor(entry.document);

        if (keys.length === 0) {
          continue;
        }

        const existingOwner = index.findOwner(entry.document, entry.id);

        if (existingOwner !== undefined) {
          throw new Error(
            `Cannot write document "${entry.id}": value ${describeFieldValue(entry.document, index.definition.field)} ` +
            `for unique index "${index.definition.field}" is already used by document "${existingOwner}".`
          );
        }

        for (const key of keys) {
          const batchOwner = seenInBatch.get(key);

          if (batchOwner !== undefined && batchOwner !== entry.id) {
            throw new Error(
              `Cannot write documents "${batchOwner}" and "${entry.id}": both use value ${JSON.stringify(key)} ` +
              `for unique index "${index.definition.field}".`
            );
          }

          seenInBatch.set(key, entry.id);
        }
      }
    }
  }

  /**
   * Scans the named index's current contents for a duplicated value, returning
   * the ids of every document sharing it, or `undefined` if there is none.
   * Used right after populating a brand-new `unique` index over a collection
   * that may already contain conflicting documents.
   */
  findDuplicate(field: string): string[] | undefined {
    return this.indexesByField.get(field)?.findDuplicate();
  }

  /**
   * Whether the index on `field` depends on dot notation (ADR 0027), through its
   * field or its partial filter. Versions up to 0.3.1 took such names literally,
   * so a file they wrote may break the constraint of a `unique` index.
   */
  dependsOnFieldPath(field: string): boolean {
    const index = this.indexesByField.get(field);

    return (
      index !== undefined &&
      (parseFieldPath(field) !== undefined || (index.partialFilter !== null && usesFieldPath(index.partialFilter)))
    );
  }

  /**
   * Adds a document to the single index on `field` (no-op if there is none).
   * Used to backfill a newly created index without touching the others.
   */
  addDocumentToIndex(field: string, document: DocumentRecord, candidate: IndexCandidate): void {
    this.indexesByField.get(field)?.add(document, candidate);
  }

  addDocument(document: DocumentRecord, candidate: IndexCandidate): void {
    for (const index of this.indexesByField.values()) {
      index.add(document, candidate);
    }
  }

  updateDocument(document: DocumentRecord, candidate: IndexCandidate): void {
    for (const index of this.indexesByField.values()) {
      index.update(document, candidate);
    }
  }

  removeDocument(id: string): void {
    for (const index of this.indexesByField.values()) {
      index.remove(id);
    }
  }

  removeIndex(field: string): void {
    if (!this.indexesByField.has(field)) {
      throw new Error(`No index exists on field "${field}".`);
    }

    this.indexesByField.delete(field);
  }

  hasIndex(field: string): boolean {
    return this.indexesByField.has(field);
  }

  /**
   * Whether the live index on `field` has exactly this definition (same type,
   * `unique` flag and partial filter, key order ignored).
   *
   * Used by compaction to decide which `idx1` records to keep: after
   * `dropIndex(field)` + `createIndex(field, <other definition>)`, the log
   * holds two `idx1` records for the same field. Compaction discards the
   * `dropi` record in between, so keeping both `idx1` records would make the
   * next replay create the field's index twice with conflicting definitions
   * and fail to open the file. Keeping only records matching the live
   * definition is safe: identical `idx1` records replay idempotently (see
   * {@link createIndex}).
   */
  hasIndexDefinition(
    field: string,
    type: SecondaryIndexType,
    unique: boolean,
    partialFilterExpression?: Query
  ): boolean {
    const existing = this.indexesByField.get(field);

    if (!existing) {
      return false;
    }

    const definition = existing.definition;

    return (
      definition.type === type &&
      definition.unique === unique &&
      partialFiltersEqual(definition.partialFilterExpression, partialFilterExpression)
    );
  }

  clearAllIndexContents(): void {
    for (const index of this.indexesByField.values()) {
      index.clearContents();
    }
  }

  clear(): void {
    this.indexesByField.clear();
  }

  plan(query: CompiledQuery, primaryIndex: PrimaryIndex): QueryPlan {
    let selectedCandidates: CandidateList | null = null;
    let selectedIndex: IndexDefinition | undefined;

    for (const predicate of fieldPredicates(query)) {
      for (const index of this.indexesForPredicate(predicate, primaryIndex, query)) {
        const candidates = index.scan(predicate);

        if (!candidates) {
          continue;
        }

        if (!selectedCandidates || candidates.length < selectedCandidates.length) {
          selectedCandidates = candidates;
          selectedIndex = index.definition;
        }
      }
    }

    return {
      candidates: selectedCandidates ?? primaryIndex.snapshot(),
      residualQuery: query,
      usedIndex: selectedIndex
    };
  }

  private indexesForPredicate(predicate: FieldPredicate, primaryIndex: PrimaryIndex, query: CompiledQuery): QueryIndex[] {
    const indexes: QueryIndex[] = [];

    if (predicate.field === primaryIndex.definition.field) {
      indexes.push(primaryIndex);
    }

    const secondaryIndex = this.indexesByField.get(predicate.field);

    // A partial index only holds the documents matching its filter, so it can
    // only narrow a query that is guaranteed to match that filter too —
    // otherwise a matching document could be missing from the candidates.
    if (secondaryIndex && (secondaryIndex.partialFilter === null || isFilterImpliedBy(secondaryIndex.partialFilter, query))) {
      indexes.push(secondaryIndex);
    }

    return indexes;
  }
}

/** Value of `field` for an error message; every value found when a path gives several. */
function describeFieldValue(document: DocumentRecord, field: string): string {
  const values = resolveFieldValues(document, field, parseFieldPath(field));

  return JSON.stringify(values.length > 1 ? values : values[0]);
}

function fieldPredicates(query: CompiledQuery): FieldPredicate[] {
  if (query.type === "field") {
    return [query];
  }

  // Only recurse into AND nodes — OR / NOR are disjunctive and cannot be
  // answered by a single index scan (we would miss documents that match a
  // branch not covered by the chosen index).
  if (query.type === "and") {
    return query.predicates.flatMap((predicate) => fieldPredicates(predicate));
  }

  return [];
}
