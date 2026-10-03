# ADR 0020: Multikey Indexing Is Automatic and Backed by Array Query Semantics; Partial Indexes Persist a JSON Filter and Are Planned by Structural Implication

## Status

Accepted.

## Context

[ADR 0006](0006-secondary-indexing-strategy.md) shipped single-field, scalar-only
indexes: `StringIndex`/`NumberIndex` silently skipped array-valued fields, and
every index held every eligible document. Two gaps from the
[index roadmap](../index-roadmap.md) (Tier 1) are closed here:

1. **"tags contains X"**: nothing could index an array field.
2. **Subset indexes**: no way to keep an index small (skip archived documents) or
   to scope a `unique` constraint to a subset (unique e-mail among non-deleted
   users).

Two facts shaped the design:

- The query evaluator had **no array semantics**: `{ tags: "x" }` did not match
  `tags: ["x", "y"]` (`valuesEqual` compared the whole array). An index entry per
  element would therefore be filtered back to nothing by the residual query
  ("indexes narrow, documents filter").
- Writing the new tests exposed a **pre-existing correctness bug**: a
  `StringIndex` answered `{ role: 5 }` (or `{ role: null }`) with "no
  candidates", and a `NumberIndex` dropped non-number operands of `$in`, even
  though documents holding those values exist but are not in the index — so
  creating an index changed `find()` results. Multikey makes this strictly worse
  (an array can mix types), so it had to be fixed first.

## Decision

- **MongoDB-style array semantics in the query evaluator, for all fields.**
  `$eq`/`$in`/`$gt`/`$gte`/`$lt`/`$lte` match when any element of an array field
  matches (`$eq`/`$in` still match the whole array too); `$ne`/`$nin` are their
  negations; `$exists`/`$type`/`$regex` keep whole-value meaning; each operator of
  a condition is evaluated independently; elements are matched one level deep.
  Applying them globally (rather than only when an index exists) keeps results
  independent of which indexes exist. Update operators (`$pull`) keep scalar
  semantics via the unchanged `evaluateFieldOperator`. **This is a behaviour
  change** (notably `$ne` on arrays) and is called out in the changelog.
- **Multikey is automatic.** No option, no new `idx1` field: an index adds one
  entry per distinct element of its type, and existing indexes pick it up on the
  next open because contents are always rebuilt from the log. A reverse map
  `id → keys` replaces `id → value` so updates remove every old key. `unique`
  applies per element; a document may repeat a value in its own array.
- **An index only answers operands of its own type.** `$eq`/`$in`/range operands
  that are not strings (string index) / finite numbers (number index) make
  `scan()` return `null`, so the planner scans instead of wrongly returning "no
  candidates". Cost: a query with a mismatched operand type (e.g. a string against
  a number index) now scans where it used to return an empty set instantly —
  correctness over a degenerate fast path.
- **Partial indexes via `partialFilterExpression`** (any `find()` query), evaluated
  on the index write path. It is persisted in `idx1` as an optional trailing
  section: marker byte `0x01`, U29 length, JSON. Non-partial records are
  byte-identical to before (databases that never use partial indexes stay
  readable by older versions). Filters containing `RegExp`/`undefined` are
  rejected since they would not survive JSON; `$regex` string + `$options` is the
  supported spelling. `unique` on a partial index constrains only matching
  documents, including when the index is created.
- **Planner: structural implication only.** A partial index is considered only
  when each top-level conjunct of the filter appears in the query's top-level
  conjuncts (same field/operator/operand, or a structurally identical `$or`/`$nor`
  node). No semantic reasoning (`$eq` ⇒ `$in`, narrower range ⇒ wider range):
  it is conservative — a missed implication costs speed, never correctness — and
  cheap to reason about.

## Consequences

- `find()` on array fields changes behaviour for everyone, indexed or not.
- Index maintenance cost is proportional to the number of array elements; a
  field with huge arrays produces huge indexes. No cap in this iteration.
- Not handled: `$regex` over array elements, `$size`/`$elemMatch`, indexing
  nested array elements or dotted paths, compound/multikey-compound indexes
  (Tier 2), smarter implication in the planner. Nothing in the format blocks them.
- Databases containing a partial index cannot be opened by versions that predate
  this change (the `idx1` record is rejected as an unrecognised layout).
- The previous accidental behaviour "an index changes the answer" is gone;
  `tests/index-equivalence.test.ts` guards the invariant across index kinds.
