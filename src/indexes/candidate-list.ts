import type { IndexCandidate } from "./types.js";

/**
 * A read-only list of query candidates: what an index scan or a query plan
 * returns, and what a cursor snapshots.
 *
 * A plain `IndexCandidate[]` satisfies this interface. {@link CandidateRange}
 * is the other implementation: a window over the primary index's sorted view
 * that materialises entries only when sliced, so planning an `_id` range costs
 * O(log n) instead of a copy (ADR 0022).
 */
export interface CandidateList {
  readonly length: number;
  /** Copies `[start, end)` (defaults: the whole list) into a new array. */
  slice(start?: number, end?: number): IndexCandidate[];
}

/**
 * Window `[start, end)` over an array of candidates sorted by `_id`.
 *
 * The array is the primary index's sorted view at the time the range was
 * created. The primary index never mutates an array once a range references
 * it (copy-on-write, see `InMemoryPrimaryIndex`), so a range is a stable
 * snapshot: later writes are invisible to it, as cursor semantics require
 * (ADR 0004).
 */
export class CandidateRange implements CandidateList {
  /** Marks the list as already ordered by `_id` (ascending). */
  readonly idOrdered = true;

  constructor(
    private readonly sorted: readonly IndexCandidate[],
    private readonly start: number,
    private readonly end: number
  ) {}

  get length(): number {
    return this.end - this.start;
  }

  slice(start = 0, end = this.length): IndexCandidate[] {
    const from = this.start + clamp(start, this.length);
    const to = this.start + clamp(end, this.length);
    return this.sorted.slice(from, Math.max(from, to));
  }
}

/** True for a candidate list known to be sorted by `_id` ascending. */
export function isIdOrdered(list: CandidateList): boolean {
  return (list as { idOrdered?: boolean }).idOrdered === true;
}

function clamp(index: number, length: number): number {
  if (index < 0) {
    return Math.max(0, length + index);
  }

  return Math.min(index, length);
}
