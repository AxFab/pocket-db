# ADR 0027: Dot Notation Resolves a Path at Evaluation Time; a Literal Dotted Key Wins

## Status

Accepted.

## Context

Up to 0.3.1, a field name was always the name of a top-level key. On
`{ address: { city: "Paris" } }`:

- `find({ "address.city": "Paris" })` returned nothing;
- `updateOne(id, { $set: { "address.city": "Lyon" } })` added a separate key
  literally named `"address.city"`.

Neither one threw. Users coming from MongoDB or NeDB write such paths from the
first day, and the NeDB migration guide even said that they worked.

Three constraints shaped the design:

- **Existing files.** `insertOne({ "a.b": 1 })` and the `$set` above have stored
  literal dotted keys, and an index can already exist on `"a.b"`. These files must
  open, and return at least what they returned before.
- **An index must never change the result of `find()`** ([ADR 0020](0020-multikey-and-partial-indexes.md)).
- **Plain field names are the common case** and must not become slower.

## Decision

**One resolver for every reader** (`src/search/field-path.ts`): the query
evaluator, both secondary indexes, `sort()` and `distinct()`. A name without a dot
keeps its former code path. A dotted name is split once, when the query, sort or
index is built.

**A literal key wins.** If the document has a top-level key equal to the whole
name, that key is used, for reads and for updates. Otherwise the name is a path.
A document that holds a literal key therefore behaves exactly as before.

**Reading a path can give several values**, as in MongoDB:

- a segment reads a key of an object (own properties only);
- on an array, a segment made of digits is a position (`"items.0.price"`);
- on an array, any other segment is read in every element that is an object
  (`"items.price"`). An array directly inside an array is not searched.

`$eq`, `$in`, `$gt`, `$gte`, `$lt`, `$lte`, `$regex` and `$type` match when one of
the values matches; `$ne`, `$nin` and `$not` are the negations. `$exists` is true
when there is at least one value. No value means a missing field, with the
existing rules: `null` still does not match a missing field.

`sort()` needs a single value. A path that has to search an array throws, like
sorting on an array already does.

**Updates address exactly one place.** Missing parent objects are created. These
cases throw, before anything is written:

- a parent holds a scalar or `null`;
- a parent is an array and the segment is not a position. An update of every
  element is not supported, nor are the positional operators (`$`, `$[]`);
- the position is past the end of the array. MongoDB fills the gap with `null`;
  here a typo in a position must not grow the document. A position equal to the
  length appends;
- a segment is empty, or is `__proto__`.

Every object on the path is copied, so the document that was read is never
modified.

**No format change.** `idx1` already stores the index field as a string, and index
contents are rebuilt on every open, so an existing index on `"a.b"` starts to
hold nested values on the next open.

**A `unique` index that uses a path only warns on open.** Before this change such an
index constrained almost nothing, so a file may hold duplicates. Failing `open()`,
as for other unique indexes, would lock users out of their data after an upgrade.
The database opens and logs a warning with the ids. New writes are checked. For the same
reason, the duplicate removal of [ADR 0026](0026-uncommitted-batch-recovery.md)
skips these indexes: it would delete documents that were valid when written. The
rule also applies when only the `partialFilterExpression` uses a path.

**Two related defects are fixed**, because paths make them more likely:

- *Number index on arrays.* Each operator of a condition is evaluated on its own,
  so `{ $gt: 4, $lt: 6 }` matches `[3, 8]`. The index looked for one key between
  both bounds and missed such documents. Documents with several keys are now
  tested operator by operator.
- *Unknown operator at the top level of a query.* `{ $not: … }` or a misspelled
  `$orr` was taken for a field name and matched nothing. It now throws. A
  `partialFilterExpression` already stored in a file is exempt, so the file still opens.

## Alternatives considered

- **Path only, ignore literal keys.** Simpler, but data stored under a literal key
  would become unreachable by queries, without any error.
- **Merge literal and nested values in queries.** A query and an update of the same
  name could then address different values.
- **Refuse dotted keys on insert.** It would break existing code for no gain, since
  the literal key keeps working.
- **Convert literal keys when the file is opened or compacted.** `compact()` moves
  records without decoding them, and guessing what the user meant is not
  its role. The key can be converted with an update:
  `{ $unset: { "a.b": 1 }, $set: { "a.b": value } }` (operators apply in order).
- **A new `idx1` marker for paths.** It would tell old and new indexes apart, but an
  old index on `"a.b"` would stay useless until recreated, and older versions
  could not open the file any more.

## Consequences

- Code that relied on `$set: { "a.b": … }` creating a literal key now writes a nested
  value, unless the document already has that key.
- A file written with paths still opens with 0.3.1, which reads the names literally:
  queries miss the nested values and unique indexes on paths are not enforced.
- An index on a path into an array of objects holds one key per value found, like a
  multikey index.
- A field whose name starts with `$` can no longer be queried at the top level, as in
  MongoDB.
- Not handled: `$elemMatch`, positional operators, `$push` with `$each`.
