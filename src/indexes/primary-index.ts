import type { DocumentRecord, FieldOperator, FieldPredicate } from "../search/index.js";
import { CandidateRange, type CandidateList } from "./candidate-list.js";
import type { IndexCandidate, PrimaryIndex } from "./types.js";

/**
 * Range operands the sorted view may answer: lowercase hex strings of any
 * length. On such strings the query evaluator's `localeCompare` and the view's
 * code-unit order agree, so the range is exactly the set of matching `_id`s.
 * For any other operand the two orders can disagree and a range could miss
 * documents, so the planner falls back to a scan (ADR 0022).
 */
const RANGE_OPERAND = /^[0-9a-f]*$/;

/**
 * Primary index: `_id` → `{ id, offset }` of the latest `put1` of each live
 * document.
 *
 * Next to the `Map`, an optional **sorted view** (candidates sorted by `_id`,
 * code-unit order) serves `_id` range predicates and `sort({ _id })` (see
 * [ADR 0022](../../docs/adr/0022-id-ordered-view-and-id-pagination.md)):
 *
 * - built on first use (`ensureSorted`), never at open, never for a
 *   collection that is not queried by `_id` range;
 * - maintained by every write once built: `push` for an id greater than the
 *   last one, binary search + `splice` otherwise and for deletes, in-place
 *   replacement for updates (candidates are immutable objects);
 * - copy-on-write: handing out a {@link CandidateRange} marks the array as
 *   shared, and the next write clones it before changing anything, so a range
 *   held by a cursor never changes.
 */
export class InMemoryPrimaryIndex implements PrimaryIndex {
  readonly definition = {
    field: "_id",
    type: "$id",
    unique: true
  } as const;

  private readonly candidatesById = new Map<string, IndexCandidate>();

  /** Candidates sorted by `_id`, or `null` until first needed. */
  private sorted: IndexCandidate[] | null = null;
  /** True once a {@link CandidateRange} references `sorted`. */
  private sortedShared = false;

  /** Number of live documents tracked by this index (O(1)). */
  get size(): number {
    return this.candidatesById.size;
  }

  add(_document: DocumentRecord, candidate: IndexCandidate): void {
    this.set(candidate.id, candidate.offset);
  }

  remove(id: string): void {
    if (!this.candidatesById.delete(id) || this.sorted === null) {
      return;
    }

    const sorted = this.writableSorted();
    const position = lowerBound(sorted, id);

    if (position < sorted.length && sorted[position].id === id) {
      sorted.splice(position, 1);
    }
  }

  update(_document: DocumentRecord, candidate: IndexCandidate): void {
    this.set(candidate.id, candidate.offset);
  }

  /**
   * `_id` uniqueness is already enforced at document-id assignment time (see
   * `PocketCollection.createDocumentId`), so the primary index never needs to
   * be consulted as a `unique`-style constraint check. These exist only to
   * satisfy the {@link QueryIndex} interface.
   */
  findOwner(): string | undefined {
    return undefined;
  }

  findDuplicate(): string[] | undefined {
    return undefined;
  }

  /**
   * Answers `_id` predicates:
   * - `$eq` / `$in` (taking precedence when present): direct `Map` lookups;
   * - `$gt` / `$gte` / `$lt` / `$lte` only: a {@link CandidateRange} over the
   *   sorted view, when every operand is a lowercase hex string;
   * - anything else: `null` (the planner falls back to another index or a scan).
   */
  scan(predicate: FieldPredicate): CandidateList | null {
    if (predicate.field !== "_id") {
      return null;
    }

    const ids = collectIdValues(predicate);

    if (ids !== undefined) {
      if (ids === null) {
        return null;
      }

      return ids.flatMap((id) => {
        const candidate = this.get(id);
        return candidate ? [candidate] : [];
      });
    }

    const bounds = collectRangeBounds(predicate.operators);
    return bounds === null ? null : this.range(bounds);
  }

  /**
   * Candidates whose `_id` lies within `bounds`, as a stable view over the
   * sorted array (O(log n), no copy). Builds the sorted view on first use.
   */
  range(bounds: IdRangeBounds): CandidateRange {
    const sorted = this.ensureSorted();

    let start = 0;
    let end = sorted.length;

    if (bounds.lower !== undefined) {
      start = bounds.lowerInclusive ? lowerBound(sorted, bounds.lower) : upperBound(sorted, bounds.lower);
    }

    if (bounds.upper !== undefined) {
      end = bounds.upperInclusive ? upperBound(sorted, bounds.upper) : lowerBound(sorted, bounds.upper);
    }

    this.sortedShared = true;
    return new CandidateRange(sorted, start, Math.max(start, end));
  }

  has(id: string): boolean {
    return this.candidatesById.has(id);
  }

  get(id: string): IndexCandidate | undefined {
    return this.candidatesById.get(id);
  }

  set(id: string, offset: number): void {
    const candidate = { id, offset };
    const existed = this.candidatesById.has(id);
    this.candidatesById.set(id, candidate);

    if (this.sorted === null) {
      return;
    }

    const sorted = this.writableSorted();
    const last = sorted[sorted.length - 1];

    if (!existed && (last === undefined || last.id < id)) {
      sorted.push(candidate);
      return;
    }

    const position = lowerBound(sorted, id);

    if (existed && position < sorted.length && sorted[position].id === id) {
      sorted[position] = candidate;
    } else {
      sorted.splice(position, 0, candidate);
    }
  }

  snapshot(): IndexCandidate[] {
    return Array.from(this.candidatesById.values());
  }

  clear(): void {
    this.candidatesById.clear();
    this.dropSorted();
  }

  clearContents(): void {
    this.candidatesById.clear();
    this.dropSorted();
  }

  /** Returns the sorted view, building it (one O(n log n) sort) if needed. */
  private ensureSorted(): IndexCandidate[] {
    if (this.sorted === null) {
      this.sorted = Array.from(this.candidatesById.values()).sort(compareById);
      this.sortedShared = false;
    }

    return this.sorted;
  }

  /** Returns the sorted view ready to be mutated, cloning it if a range references it. */
  private writableSorted(): IndexCandidate[] {
    if (this.sortedShared) {
      this.sorted = this.sorted!.slice();
      this.sortedShared = false;
    }

    return this.sorted!;
  }

  private dropSorted(): void {
    this.sorted = null;
    this.sortedShared = false;
  }
}

/** Bounds of an `_id` range; `undefined` means unbounded on that side. */
export interface IdRangeBounds {
  lower?: string;
  lowerInclusive: boolean;
  upper?: string;
  upperInclusive: boolean;
}

/** Code-unit comparison of candidate ids (same order as `compareValues` in `sort.ts`). */
export function compareById(a: IndexCandidate, b: IndexCandidate): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** First position whose id is `>= id`. */
function lowerBound(sorted: readonly IndexCandidate[], id: string): number {
  let low = 0;
  let high = sorted.length;

  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sorted[middle].id < id) low = middle + 1;
    else high = middle;
  }

  return low;
}

/** First position whose id is `> id`. */
function upperBound(sorted: readonly IndexCandidate[], id: string): number {
  let low = 0;
  let high = sorted.length;

  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sorted[middle].id <= id) low = middle + 1;
    else high = middle;
  }

  return low;
}

/**
 * Ids named by `$eq` / `$in` operators of the predicate:
 * - `undefined` when there is none (not an equality predicate);
 * - `null` when the predicate also holds an operator neither an equality nor a
 *   range the primary index understands (`$ne`, `$exists`, …): not answerable;
 * - otherwise the list of ids (range operators alongside are left to the
 *   residual query).
 */
function collectIdValues(predicate: FieldPredicate): string[] | null | undefined {
  if (predicate.operators.length === 0) {
    return null;
  }

  const ids: string[] = [];
  let hasEquality = false;

  for (const operator of predicate.operators) {
    if (operator.type === "eq") {
      hasEquality = true;

      if (typeof operator.value === "string") {
        ids.push(operator.value);
      }

      continue;
    }

    if (operator.type === "in") {
      hasEquality = true;
      ids.push(...operator.values.filter((value): value is string => typeof value === "string"));
      continue;
    }

    if (!isRangeOperator(operator)) {
      return null;
    }
  }

  if (!hasEquality) {
    return undefined;
  }

  // `$eq` with a non-string operand can match no `_id` (always a string), and
  // several `$eq`s must all hold: keep the original "no candidates" result.
  if (predicate.operators.some((operator) => operator.type === "eq" && typeof operator.value !== "string")) {
    return [];
  }

  return ids;
}

function isRangeOperator(operator: FieldOperator): operator is Extract<FieldOperator, { type: "gt" | "gte" | "lt" | "lte" }> {
  return operator.type === "gt" || operator.type === "gte" || operator.type === "lt" || operator.type === "lte";
}

/**
 * Intersects the range operators of a predicate into one `[lower, upper]`
 * window, or returns `null` when an operator is not a range operator or an
 * operand is not a lowercase hex string (see {@link RANGE_OPERAND}).
 */
function collectRangeBounds(operators: readonly FieldOperator[]): IdRangeBounds | null {
  const bounds: IdRangeBounds = { lowerInclusive: true, upperInclusive: true };

  for (const operator of operators) {
    if (!isRangeOperator(operator)) {
      return null;
    }

    const value = operator.value;

    if (typeof value !== "string" || !RANGE_OPERAND.test(value)) {
      return null;
    }

    if (operator.type === "gt" || operator.type === "gte") {
      const inclusive = operator.type === "gte";

      if (bounds.lower === undefined || value > bounds.lower || (value === bounds.lower && !inclusive)) {
        bounds.lower = value;
        bounds.lowerInclusive = inclusive;
      }
    } else {
      const inclusive = operator.type === "lte";

      if (bounds.upper === undefined || value < bounds.upper || (value === bounds.upper && !inclusive)) {
        bounds.upper = value;
        bounds.upperInclusive = inclusive;
      }
    }
  }

  return bounds;
}
