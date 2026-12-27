import {
  evaluateCompiledQuery,
  evaluateFieldOperator,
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

function isFiniteNumber(candidate: unknown): candidate is number {
  return typeof candidate === "number" && Number.isFinite(candidate);
}

/**
 * Secondary index over a number field.
 *
 * - **Multikey:** an array-valued field is indexed once per distinct finite
 *   number element (other elements are skipped), so `{ scores: { $gt: 90 } }`
 *   finds documents with at least one score above 90.
 * - **Partial:** with a `partialFilterExpression`, only documents matching the
 *   filter are indexed.
 * - **Unique:** with `unique`, no two documents may share a key (a document
 *   may repeat a value within its own array).
 */
export class NumberIndex implements SecondaryIndex {
  readonly definition: SecondaryIndexDefinition;
  readonly partialFilter: CompiledQuery | null;
  /** Segments of a dotted field name (dot notation, ADR 0027). */
  private readonly path: FieldPath | undefined;
  private readonly values = new Map<number, Map<string, IndexCandidate>>();
  /** Reverse map: the keys each document is currently stored under, used to remove it. */
  private readonly keysById = new Map<string, number[]>();
  /** Documents stored under several keys; see {@link addMultikeyMatches}. */
  private readonly multikeyIds = new Set<string>();
  private sortedValues: number[] = [];

  constructor(field: string, unique = false, partialFilterExpression?: Query) {
    const filter = partialFilterExpression === undefined ? null : compilePartialFilter(partialFilterExpression);

    this.definition = { field, type: "number", unique };
    this.partialFilter = filter?.compiled ?? null;
    this.path = parseFieldPath(field);

    if (filter) {
      this.definition.partialFilterExpression = filter.expression;
    }
  }

  keysFor(document: DocumentRecord): number[] {
    if (this.partialFilter && !evaluateCompiledQuery(this.partialFilter, document)) {
      return [];
    }

    return collectFieldKeys(document, this.definition.field, this.path, isFiniteNumber);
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
        insertSorted(this.sortedValues, key);
      }

      candidates.set(candidate.id, candidate);
    }

    this.keysById.set(candidate.id, keys);

    if (keys.length > 1) {
      this.multikeyIds.add(candidate.id);
    }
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
        removeSorted(this.sortedValues, key);
      }
    }

    this.keysById.delete(id);
    this.multikeyIds.delete(id);
  }

  update(document: DocumentRecord, candidate: IndexCandidate): void {
    this.remove(candidate.id);
    this.add(document, candidate);
  }

  clearContents(): void {
    this.values.clear();
    this.keysById.clear();
    this.multikeyIds.clear();
    this.sortedValues = [];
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

    const range = numberPredicateRange(predicate);

    if (!range) {
      return null;
    }

    const values = range.values ?? this.valuesInRange(range);
    const candidates = new Map<string, IndexCandidate>();

    for (const value of values) {
      for (const [id, candidate] of this.values.get(value) ?? []) {
        candidates.set(id, candidate);
      }
    }

    if (predicate.operators.length > 1) {
      this.addMultikeyMatches(predicate, candidates);
    }

    return Array.from(candidates.values());
  }

  /**
   * Adds the documents with several keys that satisfy each operator of the
   * predicate with a different key.
   *
   * The query evaluates every operator on its own, so `{ $gt: 4, $lt: 6 }` matches
   * `[3, 8]` although no element is between the two bounds. Looking for one key
   * that satisfies all operators, as the range scan does, is only complete for
   * documents with a single key.
   */
  private addMultikeyMatches(predicate: FieldPredicate, candidates: Map<string, IndexCandidate>): void {
    for (const id of this.multikeyIds) {
      if (candidates.has(id)) {
        continue;
      }

      const keys = this.keysById.get(id)!;
      const matches = predicate.operators.every((operator) =>
        keys.some((key) => evaluateFieldOperator(operator, key, true))
      );

      if (matches) {
        candidates.set(id, this.values.get(keys[0])!.get(id)!);
      }
    }
  }

  private valuesInRange(range: NumberRange): number[] {
    return this.sortedValues.filter((value) => {
      return (
        (range.minExclusive === null || value > range.minExclusive) &&
        (range.minInclusive === null || value >= range.minInclusive) &&
        (range.maxExclusive === null || value < range.maxExclusive) &&
        (range.maxInclusive === null || value <= range.maxInclusive)
      );
    });
  }
}

interface NumberRange {
  minExclusive: number | null;
  minInclusive: number | null;
  maxExclusive: number | null;
  maxInclusive: number | null;
  values?: number[];
}

/**
 * The number range / value set a predicate asks for, or `null` when the index
 * cannot answer it.
 *
 * Every operand must be a finite number. An operand of another type (a string,
 * `null`, an array...) can match documents this index does not hold — a scalar
 * of that type, or an array containing it — so answering "no candidates" would
 * be wrong; `null` makes the planner fall back to a scan.
 */
function numberPredicateRange(predicate: FieldPredicate): NumberRange | null {
  if (predicate.operators.length === 0) {
    return null;
  }

  let minExclusive: number | null = null;
  let minInclusive: number | null = null;
  let maxExclusive: number | null = null;
  let maxInclusive: number | null = null;
  let equalityValues: number[] | null = null;

  for (const operator of predicate.operators) {
    if (operator.type === "eq") {
      if (!isFiniteNumber(operator.value)) {
        return null;
      }
      equalityValues = [operator.value];
      continue;
    }

    if (operator.type === "in") {
      if (!operator.values.every(isFiniteNumber)) {
        return null;
      }

      equalityValues = operator.values;
      continue;
    }

    if (operator.type === "gt") {
      if (!isFiniteNumber(operator.value)) {
        return null;
      }
      minExclusive = Math.max(minExclusive ?? Number.NEGATIVE_INFINITY, operator.value);
      continue;
    }

    if (operator.type === "gte") {
      if (!isFiniteNumber(operator.value)) {
        return null;
      }
      minInclusive = Math.max(minInclusive ?? Number.NEGATIVE_INFINITY, operator.value);
      continue;
    }

    if (operator.type === "lt") {
      if (!isFiniteNumber(operator.value)) {
        return null;
      }
      maxExclusive = Math.min(maxExclusive ?? Number.POSITIVE_INFINITY, operator.value);
      continue;
    }

    if (operator.type === "lte") {
      if (!isFiniteNumber(operator.value)) {
        return null;
      }
      maxInclusive = Math.min(maxInclusive ?? Number.POSITIVE_INFINITY, operator.value);
      continue;
    }

    // ne, nin, not, exists — cannot be answered by a range scan; fall back.
    return null;
  }

  if (equalityValues) {
    return {
      minExclusive,
      minInclusive,
      maxExclusive,
      maxInclusive,
      values: equalityValues.filter((value) => {
        return (
          (minExclusive === null || value > minExclusive) &&
          (minInclusive === null || value >= minInclusive) &&
          (maxExclusive === null || value < maxExclusive) &&
          (maxInclusive === null || value <= maxInclusive)
        );
      })
    };
  }

  return { minExclusive, minInclusive, maxExclusive, maxInclusive };
}

/** Index of the first element `>= value` in an ascending array (binary search). */
function lowerBound(values: number[], value: number): number {
  let low = 0;
  let high = values.length;

  while (low < high) {
    const middle = Math.floor((low + high) / 2);

    if (values[middle] < value) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  return low;
}

function insertSorted(values: number[], value: number): void {
  values.splice(lowerBound(values, value), 0, value);
}

function removeSorted(values: number[], value: number): void {
  const position = lowerBound(values, value);

  if (values[position] === value) {
    values.splice(position, 1);
  }
}
