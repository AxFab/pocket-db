import { resolveFieldValues, type DocumentRecord, type DocumentValue, type FieldPath } from "../search/index.js";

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

/**
 * Index keys of `field` in `document`: {@link collectIndexKeys} for a plain name,
 * and the union of the keys of every value found for a dotted path (ADR 0027), so
 * `"items.price"` over an array of objects is multikey like an array of numbers.
 */
export function collectFieldKeys<T extends string | number>(
  document: DocumentRecord,
  field: string,
  path: FieldPath | undefined,
  accepts: (candidate: unknown) => candidate is T
): T[] {
  if (path === undefined) {
    return collectIndexKeys(document[field], accepts);
  }

  const values = resolveFieldValues(document, field, path);

  if (values.length <= 1) {
    return collectIndexKeys(values[0], accepts);
  }

  return Array.from(new Set(values.flatMap((value) => collectIndexKeys(value, accepts))));
}
