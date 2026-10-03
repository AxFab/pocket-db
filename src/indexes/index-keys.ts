import type { DocumentValue } from "../search/index.js";

/**
 * Extracts the index keys a field value contributes to a single-type index.
 *
 * - A scalar accepted by `accepts` contributes itself.
 * - An array is a **multikey** value: every distinct element accepted by
 *   `accepts` contributes one key (elements of another type, `null`, and
 *   nested arrays/objects are skipped, so `["a", 1, null]` yields `["a"]` for a
 *   string index and `[1]` for a number index). Arrays are only fanned out one
 *   level deep.
 * - Anything else (missing field, other type, empty array) contributes nothing.
 *
 * Keys are de-duplicated: a document appears at most once per key, and
 * `["a", "a"]` is one key (a document never conflicts with itself under a
 * `unique` index).
 */
export function collectIndexKeys<T extends string | number>(
  value: DocumentValue | undefined,
  accepts: (candidate: unknown) => candidate is T
): T[] {
  if (Array.isArray(value)) {
    const keys = new Set<T>();

    for (const element of value) {
      if (accepts(element)) {
        keys.add(element);
      }
    }

    return Array.from(keys);
  }

  return accepts(value) ? [value] : [];
}
