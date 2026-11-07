import type { CompiledQuery, DocumentRecord, FieldPredicate, Query } from "../search/index.js";
import type { CandidateList } from "./candidate-list.js";

export type { CandidateList } from "./candidate-list.js";

export type IndexType = "$id" | "string" | "number";
export type SecondaryIndexType = Exclude<IndexType, "$id">;

export interface IndexDefinition {
  field: string;
  type: IndexType;
  /** Whether this index rejects writes that would duplicate a value already held by another document. */
  unique: boolean;
  /**
   * When present, only documents matching this filter are indexed (a *partial*
   * index). Absent for an ordinary index that holds every eligible document.
   */
  partialFilterExpression?: Query;
}

export interface SecondaryIndexDefinition {
  field: string;
  type: SecondaryIndexType;
  /** Whether this index rejects writes that would duplicate a value already held by another document. */
  unique: boolean;
  /** Filter restricting which documents are indexed (see {@link IndexDefinition.partialFilterExpression}). */
  partialFilterExpression?: Query;
}

export interface IndexCandidate {
  id: string;
  offset: number;
}

export interface QueryIndex {
  readonly definition: IndexDefinition;

  add(document: DocumentRecord, candidate: IndexCandidate): void;

  remove(id: string): void;

  update(document: DocumentRecord, candidate: IndexCandidate): void;

  /**
   * Candidates that may match `predicate` (a superset), or `null` when this
   * index cannot answer it (the planner then ignores it).
   */
  scan(predicate: FieldPredicate): CandidateList | null;

  clearContents(): void;

  /**
   * Returns the id of the document currently holding the same indexed value as
   * `document` (i.e. the value at `document[definition.field]`), excluding
   * `excludeId` (used when the document being checked is itself an existing,
   * in-place write). Returns `undefined` when the document's value is not of
   * the indexed type (nothing to conflict with) or no other document holds it.
   *
   * Used to enforce `unique` indexes on the write path, ahead of appending the
   * operation record — writes are append-only and cannot be rolled back once
   * written, so the check must happen before the append.
   */
  findOwner(document: DocumentRecord, excludeId?: string): string | undefined;

  /**
   * Scans the index's current contents for a value held by more than one
   * document, returning the ids of every document sharing that value, or
   * `undefined` if every indexed value is unique. Used when a `unique` index
   * is first created over a collection that may already contain duplicates.
   */
  findDuplicate(): string[] | undefined;
}

/**
 * A user-created single-field index (`StringIndex` / `NumberIndex`).
 *
 * Secondary indexes are *multikey*: an array-valued field contributes one key
 * per distinct element of the index's type. They may also be *partial*, in
 * which case only documents matching {@link SecondaryIndex.partialFilter} are
 * indexed.
 */
export interface SecondaryIndex extends QueryIndex {
  readonly definition: SecondaryIndexDefinition;

  /** Compiled `partialFilterExpression`, or `null` for an index over every document. */
  readonly partialFilter: CompiledQuery | null;

  /**
   * The keys `document` would be stored under in this index: `[]` when the
   * document does not match the partial filter or its field holds nothing of
   * the index's type, one key for a scalar, one per distinct element for an
   * array. Used by the unique-constraint checks.
   */
  keysFor(document: DocumentRecord): Array<string | number>;
}

export interface PrimaryIndex extends QueryIndex {
  readonly definition: { field: "_id"; type: "$id"; unique: true };

  has(id: string): boolean;

  get(id: string): IndexCandidate | undefined;

  set(id: string, offset: number): void;

  snapshot(): IndexCandidate[];
}

export interface QueryPlan {
  candidates: CandidateList;
  residualQuery: CompiledQuery;
  usedIndex?: IndexDefinition;
}
