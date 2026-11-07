# ADR 0023: Serve `sort()` on a Number-Indexed Field from the Index Order

## Status

Proposed. Not implemented. Follows [ADR 0022](0022-id-ordered-view-and-id-pagination.md),
which serves `sort({ _id })` from a sorted view of the primary index.

## Context

`sort()` on any field other than `_id` is eager: the cursor reads and decodes
every matching candidate, sorts them in memory with `compareValues`, then
applies `skip`/`limit`. `find().sort({ age: 1 }).limit(10)` on a 500K-document
collection reads 500K documents to return 10.

A `NumberIndex` already keeps a sorted array of its distinct values
(`sortedValues`, used for range queries). Walking it in order and stopping once
`limit` matching documents are found would read about `limit` documents
instead of all of them.

The constraint: **the result must be exactly the result of the eager sort**,
for every document, whatever the types stored in the field. The index does not
hold everything the sort sees:

| Value of the sort field | In the `NumberIndex`? | Position required by `compareValues` |
|---|---|---|
| Missing, `null`, `NaN` | no | first in ascending, last in descending |
| Boolean | no | before numbers (type rank 1 vs 2) |
| Finite number | yes | by value |
| `±Infinity` | no (non-finite values are skipped) | by value, among numbers |
| String | no | after numbers (type rank 3) |
| Array or object | its number elements, yes | `compareValues` throws |
| Any value, document outside a partial filter | no | by its value |

## Proposal

Use the index order only when it can be made exactly equivalent, otherwise
fall back to the eager sort:

1. **Eligibility.** First sort field is a field with a non-partial
   `NumberIndex` (or a partial one whose filter is implied by the query,
   ADR 0020 rule). Ties on the first field are ordered by the following sort
   fields: documents sharing one index value are read together and sorted in
   memory by the remaining fields (a value bucket is a natural batch).
2. **Documents outside the index.** Their set is "candidates minus indexed
   ids", computable from ids alone (no read). They must be read to know their
   type (missing/`null`/boolean vs string vs `±Infinity`) and placed in their
   type rank group: in ascending order missing/`null`/`NaN` and booleans come
   before the indexed numbers, strings after; reverse for descending.
   `±Infinity` sorts among numbers and must be merged at the ends of the
   number run. If this group is large, the gain disappears; a threshold (for
   example, more than a few percent of the candidates outside the index) can
   send the query to the eager path.
3. **Arrays.** The eager sort throws on an array value. The index knows which
   documents contributed several keys or came from an array (`keysById`);
   such a document among the candidates must make the indexed path throw the
   same error, at the latest when it would be emitted. Exact error timing (the
   eager path throws before returning anything) must be preserved: the check
   has to run on the whole candidate set before the first result.
4. **Streaming.** Walk `sortedValues` in the sort direction; for each value,
   take its candidates that are in the query's candidate set, read them by
   offset through the windowed reader, apply the residual query, emit; stop at
   `limit` (after `skip`).
5. **Tests.** A differential test in the spirit of
   `tests/index-equivalence.test.ts`: for mixed-type data (missing, `null`,
   booleans, `NaN`, `±Infinity`, numbers, strings, arrays) and every
   combination of direction, secondary sort fields, `skip`, `limit` and
   filters, `sort()` must return exactly the same documents in the same order,
   and throw in the same cases, with and without the index.

## Open questions

- Is the group of documents outside the index worth handling, or should any
  such document send the query to the eager path? (Simpler; most indexed
  numeric fields are always numbers.)
- `StringIndex` has no sorted structure. Extending this to string sorts needs
  one (and must use the same string order as `sort()`, code-unit, which
  differs from the evaluator's `localeCompare`, see ADR 0022).
- Interaction with `count()` and `distinct()`: none expected, they do not sort.

## Consequences (if accepted)

- `sort({ field }).limit(k)` on a number-indexed field reads about `k`
  documents instead of every candidate.
- More planner logic and one more differential test suite to maintain.
- No change for sorts on unindexed fields, which keep the eager path.
