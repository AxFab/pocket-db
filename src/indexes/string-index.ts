import {
  evaluateCompiledQuery,
  parseFieldPath,
  type CompiledQuery,
  type DocumentRecord,
  type FieldPath,
  type FieldPredicate,
  type Query
} from "../search/index.js";
import { collectFieldKeys } from "./index-keys.js";
import { compilePartialFilter } from "./partial-filter.js";
import type { IndexCandidate, SecondaryIndex, SecondaryIndexDefinition } from "./types.js";

function isString(candidate: unknown): candidate is string {
  return typeof candidate === "string";
}

/**
 * Secondary index over a string field.
 *
 * - **Multikey:** an array-valued field is indexed once per distinct string
 *   element (non-string elements are skipped), so `{ tags: "x" }` finds
 *   documents whose `tags` array contains `"x"`.
 * - **Partial:** with a `partialFilterExpression`, only documents matching the
 *   filter are indexed.
 * - **Unique:** with `unique`, no two documents may share a key (a document
 *   may repeat a value within its own array).
 */
export class StringIndex implements SecondaryIndex {
  readonly definition: SecondaryIndexDefinition;
  readonly partialFilter: CompiledQuery | null;
  /** Segments of a dotted field name (dot notation, ADR 0027). */
  private readonly path: FieldPath | undefined;
  private readonly values = new Map<string, Map<string, IndexCandidate>>();
  /** Reverse map: the keys each document is currently stored under, used to remove it. */
  private readonly keysById = new Map<string, string[]>();

  constructor(field: string, unique = false, partialFilterExpression?: Query) {
    const filter = partialFilterExpression === undefined ? null : compilePartialFilter(partialFilterExpression);

    this.definition = { field, type: "string", unique };
    this.partialFilter = filter?.compiled ?? null;
    this.path = parseFieldPath(field);

    if (filter) {
      this.definition.partialFilterExpression = filter.expression;
    }
  }

  keysFor(document: DocumentRecord): string[] {
    if (this.partialFilter && !evaluateCompiledQuery(this.partialFilter, document)) {
      return [];
    }

    return collectFieldKeys(document, this.definition.field, this.path, isString);
  }

  add(document: DocumentRecord, candidate: IndexCandidate): void {
    const keys = this.keysFor(document);

    if (keys.length === 0) {
      return;
    }

    for (const key of keys) {
      let candidates = this.values.get(key);

      if (!candidates) {
        candidates = new Map();
        this.values.set(key, candidates);
      }

      candidates.set(candidate.id, candidate);
    }

    this.keysById.set(candidate.id, keys);
  }

  remove(id: string): void {
    const keys = this.keysById.get(id);

    if (keys === undefined) {
      return;
    }

    for (const key of keys) {
      const candidates = this.values.get(key);
      candidates?.delete(id);

      if (candidates?.size === 0) {
        this.values.delete(key);
      }
    }

    this.keysById.delete(id);
  }

  update(document: DocumentRecord, candidate: IndexCandidate): void {
    this.remove(candidate.id);
    this.add(document, candidate);
  }

  clearContents(): void {
    this.values.clear();
    this.keysById.clear();
  }

  findOwner(document: DocumentRecord, excludeId?: string): string | undefined {
    for (const key of this.keysFor(document)) {
      for (const id of this.values.get(key)?.keys() ?? []) {
        if (id !== excludeId) {
          return id;
        }
      }
    }

    return undefined;
  }

  findDuplicate(): string[] | undefined {
    for (const candidates of this.values.values()) {
      if (candidates.size > 1) {
        return Array.from(candidates.keys());
      }
    }

    return undefined;
  }

  scan(predicate: FieldPredicate): IndexCandidate[] | null {
    if (predicate.field !== this.definition.field) {
      return null;
    }

    const equalityValues = collectStringEqualityValues(predicate);

    if (!equalityValues) {
      return null;
    }

    const candidates = new Map<string, IndexCandidate>();

    for (const value of equalityValues) {
      for (const [id, candidate] of this.values.get(value) ?? []) {
        candidates.set(id, candidate);
      }
    }

    return Array.from(candidates.values());
  }
}

/**
 * The string values an `$eq`/`$in` predicate asks for, or `null` when the
 * index cannot answer the predicate.
 *
 * Every operand must be a string. An operand of another type (a number, `null`,
 * an array...) can match documents this index does not hold — a scalar of that
 * type, or an array containing it — so answering "no candidates" would be
 * wrong; `null` makes the planner fall back to a scan.
 */
function collectStringEqualityValues(predicate: FieldPredicate): string[] | null {
  if (predicate.operators.length === 0) {
    return null;
  }

  const values: string[] = [];

  for (const operator of predicate.operators) {
    if (operator.type === "eq") {
      if (typeof operator.value !== "string") {
        return null;
      }

      values.push(operator.value);
      continue;
    }

    if (operator.type === "in") {
      if (!operator.values.every(isString)) {
        return null;
      }

      values.push(...operator.values);
      continue;
    }

    return null;
  }

  return values;
}
