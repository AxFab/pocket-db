# ADR 0022: `_id` Ranges and `sort({ _id })` Are Served by a Lazily Built, Copy-on-Write Sorted View of the Primary Index

## Status

Accepted (V1.2).

## Context

[ADR 0021](0021-bounded-windowed-reads.md) made the order of unsorted `find()`
results unspecified, and documented `sort({ _id: 1 })` as the way to get a
stable order. Applications that walk a whole collection (the genealogy project
does it for `individuals`, `families` and `places`) need stable pagination that
survives writes between pages. The MongoDB idiom for that is:

```ts
col.find({ _id: { $gt: lastId } }).sort({ _id: 1 }).limit(250)
```

It is exact under concurrent writes: an update never changes `_id`, a deleted
document disappears from later pages, an inserted document with a greater
`_id` (generated ObjectIds grow with time) appears in a later page.

Before this ADR the idiom was correct but slow, for three reasons:

1. The primary index answered only `$eq`/`$in` on `_id`. `{ _id: { $gt } }`
   fell back to reading and decoding the whole collection.
2. `sort()` was always eager: it read and decoded every candidate before the
   first result, even for a sort on `_id`, whose value is already in the
   candidate (`{ id, offset }`) and needs no read at all.
3. Every `find()` copied the full candidate set (`primaryIndex.snapshot()` is
   `Array.from(Map)`): O(n) per page.

## Decision

### 1. A sorted view of the primary index, built on first use

`InMemoryPrimaryIndex` keeps, next to its `Map<id, candidate>`, an optional
array of the same candidates sorted by `_id`:

- **Order:** code-unit order (`<`), the order `compareValues` in `sort.ts` uses.
  `_id` values are always 24 lowercase hex characters, so this is also byte
  order and, for generated ObjectIds, creation-time order.
- **Lazy:** the array is built (one `O(n log n)` sort) the first time an `_id`
  range is planned. A collection never queried that way pays nothing, neither
  at `open()` nor on writes. `clear()` drops it.
- **Maintenance** once built: an insert whose `_id` is greater than the last
  one is a `push` (the common case for generated ids); any other insert, and
  every delete, is a binary search plus `splice` (O(n) memmove, ~0.5ms at 500K
  entries); an update replaces the entry found by binary search. Candidates
  are immutable `{ id, offset }` objects (`set()` already creates a new one on
  every write), so an entry is replaced, never mutated.
- **Copy-on-write snapshots:** a cursor over an `_id` range keeps a reference
  to the array plus `[start, end)` bounds (`CandidateRange`), O(1) instead of a
  copy. Creating such a view marks the array *shared*; the next write clones
  the array (O(n)) before changing it, and the clone is not shared. The views
  keep the old array, which is never mutated again, so the cursor snapshot
  invariant ([ADR 0004](0004-cursor-snapshot-semantics.md)) holds. Read-only
  pagination copies nothing; pagination with writes between pages costs one
  clone per page, the same order as the former per-page snapshot copy.

Deletes use a plain `splice` per document for now (including inside
`deleteMany`). Whether batch deletes need a single filtering pass, or
tombstones, will be decided from benchmarks and real use.

### 2. The planner answers `_id` ranges from the view

`$gt`, `$gte`, `$lt`, `$lte` on `_id` (alone or combined, e.g. a `$gte`/`$lt`
window) are resolved by binary search into a `CandidateRange`. `$eq`/`$in` keep
their direct `Map` lookups and take precedence when present in the same
predicate (the residual query applies the range).

The range is only used when every range operand is a string made of
`[0-9a-f]` characters. The query evaluator compares strings with
`localeCompare`, while the view uses code-unit order. Both agree on lowercase
hex strings of any length, so the range is then exactly the set of matching
`_id`s. For another operand (uppercase, other characters, non-string) the two
orders can disagree, and a range computed in code-unit order could miss a
document the evaluator accepts; the planner returns no candidates set for that
predicate, i.e. a full scan, which is always correct (residual evaluation, as
everywhere: "indexes narrow, documents filter").

The size of a range is known in O(1), so it competes with secondary indexes
in the planner exactly like any other candidate set (smallest wins).

`QueryIndex.scan()` and `QueryPlan.candidates` now return a `CandidateList`
(`length` + `slice()`): an array, or a `CandidateRange` that materialises
entries only when sliced.

### 3. `sort({ _id: ±1 })` streams instead of reading everything first

When the first sort field is `_id` (further fields cannot change the order,
`_id` being unique), the cursor takes an *id-ordered* path:

- **Candidate order without reads:** a `CandidateRange` from the view is
  already in `_id` order. Any other candidate list (secondary index, full
  snapshot) is copied and sorted by `id` (O(k log k) on references, no read).
  Descending order walks the list from the end.
- **Batched reads in file order, emitted in `_id` order:** the cursor takes
  the next batch of candidates in `_id` order (64, doubling up to 4,096 per
  batch), sorts the batch by offset, reads it through the windowed reader of
  ADR 0021 (one reader per cursor, the batch offsets appended as a new
  ascending run), decodes it, then returns its documents in `_id` order,
  applying the residual query, `skip` and `limit`. Memory: at most one batch of
  decoded documents.
- **`limit`:** for a match-all query a batch never exceeds what the limit
  still needs; with `limit(250)` about 250 documents are read. A filtered query
  reads batches until the limit is met.
- **`skip`:** with a match-all query, the first `skip` candidates in `_id`
  order are dropped without being read (O(1)), as on the unsorted path.

Any other sort (first field not `_id`) is unchanged: eager, in memory, with
`compareValues`. Using a secondary index to serve a sort is the subject of
[ADR 0023](0023-index-provided-sort-order.md) (proposed).

## Consequences

- The pagination idiom costs O(log n + page) per page and O(n) for a full
  walk, instead of an O(n) copy per page (O(n²/page) for a full walk), and is
  exact under concurrent writes.
- `find({ _id: { $gte: a, $lt: b } })` and `sort({ _id: -1 }).limit(k)` ("latest
  documents") are served without reading the collection. Without an `_id`
  range in the query, `sort({ _id })` still copies and sorts the candidate
  references (no document read), O(n log n) per query on references.
- Memory: one reference per document for collections whose view was built
  (~7MB for 828K documents), plus a transient clone after a write that follows
  a range query.
- Deletes and out-of-order inserts on a collection whose view exists cost an
  O(n) `splice`. Measured later with benchmarks and real use (see Decision 1).
- Range operands outside `[0-9a-f]` keep the full-scan behaviour. The
  underlying inconsistency (evaluator `localeCompare` vs sort `<`) is
  pre-existing and out of scope here; it is noted for a later fix.

## Measurements

`sources` collection of the 1.1GB benchmark file (593K documents), Linux VM,
Node 22:

| Case | Time |
|---|---|
| Building the sorted view (first `_id` range) | 27ms, once |
| 40 pages of 250, `find().skip(k).limit(250)` | 146ms |
| 40 pages of 250, keyset (`_id: { $gt }` + `sort` + `limit`) | 57ms |
| One page at 90% of the collection: `skip` / keyset | 2.0ms / 1.3ms |
| `sort({ _id: 1 }).skip(k).limit(1)` without an `_id` range (sorts references) | 26ms |
| 10 latest documents (`sort({ _id: -1 }).limit(10)` on a range) | 0.2ms |
| Full keyset walk, pages of 1,000 | 2.5s (593K documents decoded) |

Match-all `skip()` was already O(1) (ADR 0021): the per-page cost of
`skip`/`limit` is the snapshot copy. The keyset idiom removes that copy and,
above all, stays exact under writes between pages, which `skip` does not.

Cross-engine suite (`pageById (50)`, 1,000 documents, one run): pocket-db
~8.4K ops/s, SQLite in memory ~31.5K, json-file and lowdb ~10.6K (filter +
sort + slice in memory), LokiJS ~1.7K.

## Alternatives Considered

- **A proprietary `after: _id` cursor option.** Rejected: the MongoDB idiom
  needs no new API and composes with any filter.
- **Always use the sorted view as the planner's fallback (instead of
  `snapshot()`).** Would remove the O(n) copy from every unfiltered `find()`,
  but would build and maintain the view for every collection ever scanned, and
  mark it shared on every `find()`: any write following a query (including the
  `find()` inside `updateOne(query)`) would then clone the whole array.
  Rejected for now.
- **A B-tree or chunked copy-on-write structure.** Would make writes after a
  shared view O(chunk) instead of O(n). More code; not needed at the sizes
  measured so far. Possible evolution if clones show up in profiles.
- **Tombstones for deletes.** O(log n) deletes, but every scan skips dead
  entries and the array needs periodic compaction. Deferred (see Decision 1).
