# Migrating from NeDB

[NeDB](https://github.com/louischatriot/nedb) and its maintained fork
[@seald-io/nedb](https://github.com/seald/nedb) popularised the idea of an
embedded, MongoDB-style database for Node.js. pocket-db keeps that API style
and changes the storage model underneath it.

## What changes

| | NeDB | pocket-db |
|---|---|---|
| Where documents live | The whole dataset is held in memory | On disk; only indexes are held in memory |
| Startup | Reads every line, then rewrites (compacts) the whole file | Replays the log to rebuild indexes; never rewrites the file |
| Compaction | Whole-file rewrite on every load, or on an interval | Manual `db.compact()`, in place, single forward pass |
| Files | One file per datastore | One `.pdb` file holds any number of collections |
| API style | Callbacks, or `*Async` promises | Synchronous |
| Crash safety | Append-only lines | Append-only CRC-protected records, atomic batches, torn-tail recovery |
| `_id` | 16-character alphanumeric string | 24-character lowercase hex (ObjectId layout) |

Because pocket-db calls are synchronous, there is no `await` and no callback:
a call returns once its record is appended to the file.

## API mapping

| NeDB (@seald-io/nedb) | pocket-db |
|---|---|
| `new Datastore({ filename: "users.db", autoload: true })` | `const db = pocketDb("./app.pdb"); const users = db.collection("users");` |
| `await users.insertAsync(doc)` | `users.insertOne(doc)` |
| `await users.insertAsync([a, b])` | `users.insertMany([a, b])` |
| `await users.findAsync(query)` | `users.find(query).toArray()` |
| `await users.findOneAsync(query)` | `users.findOne(query)` |
| `await users.find(q).sort(s).skip(n).limit(k).execAsync()` | `users.find(q).sort(s).skip(n).limit(k).toArray()` |
| `await users.countAsync(query)` | `users.countDocuments(query)` |
| `await users.updateAsync(q, update)` | `users.updateOne(q, update)` |
| `await users.updateAsync(q, update, { multi: true })` | `users.updateMany(q, update)` |
| `await users.updateAsync(q, replacement)` (no operators) | `users.replaceOne({ ...replacement, _id })` |
| `await users.removeAsync(q)` | `users.deleteOne(q)` |
| `await users.removeAsync(q, { multi: true })` | `users.deleteMany(q)` |
| `await users.ensureIndexAsync({ fieldName: "email", unique: true })` | `users.createIndex("email", { type: "string", unique: true })` |
| `await users.ensureIndexAsync({ fieldName: "email", sparse: true })` | `users.createIndex("email", { type: "string", partialFilterExpression: { email: { $exists: true } } })` |
| `await users.removeIndexAsync("email")` | `users.dropIndex("email")` |
| `await users.compactDatafileAsync()` | `db.compact()` |

Query operators (`$lt`, `$lte`, `$gt`, `$gte`, `$in`, `$nin`, `$ne`,
`$exists`, `$regex`, `$not`, `$and`, `$or`) and the common update operators
(`$set`, `$unset`, `$inc`, `$push`, `$addToSet`, `$pop`, `$pull`, `$min`,
`$max`) keep their names and, apart from the differences below, their meaning.
As in NeDB, `$inc`, `$min`, `$max`, `$push` and `$addToSet` create a missing
field.

## Differences to watch for

- **No dot notation.** pocket-db reads `"address.city"` as the name of a
  top-level field. As a query, it does not find `{ address: { city: "Paris" } }`;
  in `$set`, it adds a separate `"address.city"` key. Neither one throws, so
  search your code for dotted names before you migrate. Copy the nested fields
  you query on to the top level (`addressCity`), and update a nested value by
  setting the whole object:
  `$set: { address: { ...user.address, city: "Paris" } }`.
- **`$not` applies to one field.** Replace NeDB's `{ $not: { role: "admin" } }`
  with `{ $nor: [{ role: "admin" }] }`. A top-level `$not` matches nothing.
- **Arrays.** `{ tags: { $ne: "red" } }` and `{ tags: { $nin: ["red"] } }`
  exclude every document whose array contains `"red"`, as in MongoDB; NeDB keeps
  it if another element differs. `$regex` tests string fields, not the elements
  of an array. `{ tags: { $exists: true } }` matches an empty array.
- **Object equality.** `{ size: { w: 1, h: 2 } }` only matches an object whose
  keys are in the same order.
- **`_id` format.** pocket-db accepts a custom `_id` only in its 24-hex
  ObjectId format. NeDB ids must be dropped (a new id is generated) or kept in
  another field, as the migration script below does.
- **Index types.** A pocket-db secondary index is typed: `"string"` or
  `"number"`. Values of another type are simply not indexed (queries still
  return them, through a scan). Pick the type your field actually holds.
- **Not supported yet:** `upsert`, `returnUpdatedDocs`, projections,
  `$size`, `$elemMatch`, `$where`, `$push` with `$each` / `$slice` (the object
  is appended as a plain value), TTL indexes (`expireAfterSeconds`) and
  `timestampData`. Write the equivalent in application code (for an upsert:
  `findOne`, then `updateOne` or `insertOne`).
- **Single process.** Like NeDB, a database file belongs to one process at a
  time; pocket-db enforces it with a lock file (see
  [File locking](../README.md#file-locking)).
- **Unsorted order.** `find()` without `sort()` returns documents in an
  unspecified order. Sort explicitly when order matters.

## One-shot migration script

NeDB datafiles are newline-delimited JSON, where a later line for the same
`_id` replaces an earlier one and `{ "$$deleted": true }` marks a deletion.
The script below replays that log, then inserts the surviving documents into
a pocket-db collection, keeping the old id in `nedbId`. It needs nothing but
pocket-db itself. A tested, ready-to-run version (with `$$date` conversion) is
in [pocket-examples/05_nedb_migration](https://github.com/AxFab/pocket-examples/tree/develop/05_nedb_migration).

```ts
// migrate-nedb.ts — usage: npx tsx migrate-nedb.ts users.db app.pdb users
import { readFileSync } from "node:fs";
import { pocketDb } from "@axfab/pocket-db";

const [source, target, collectionName] = process.argv.slice(2);

/** Live documents of a NeDB datafile, keyed by their NeDB `_id`. */
const live = new Map<string, Record<string, unknown>>();
for (const line of readFileSync(source, "utf8").split("\n")) {
  if (!line.trim()) continue;
  const record = JSON.parse(line);
  if (record.$$indexCreated) continue;          // index definitions, not documents
  if (record.$$deleted) live.delete(record._id);
  else live.set(record._id, record);
}

const db = pocketDb(target);
const collection = db.collection(collectionName);
const documents = [...live.values()].map(({ _id, ...rest }) => ({ ...rest, nedbId: _id }));
collection.insertMany(documents);               // one atomic batch
collection.createIndex("nedbId", { type: "string", unique: true });
console.log(`Migrated ${documents.length} documents into ${collectionName}`);
db.close();
```

NeDB stores dates as `{ "$$date": <milliseconds> }`. If your documents hold
dates, convert them while mapping (for example to ISO strings or numbers),
since pocket-db stores plain JSON values.
