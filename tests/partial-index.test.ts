import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { pocketDb } from "../src/index.js";
import { IndexManager, InMemoryPrimaryIndex } from "../src/indexes/index.js";
import { compilePartialFilter, isFilterImpliedBy, partialFiltersEqual } from "../src/indexes/partial-filter.js";
import { compileQuery } from "../src/search/index.js";

/**
 * Partial indexes: `createIndex(field, { type, partialFilterExpression })`
 * indexes only the documents matching the filter. The filter is persisted in
 * `idx1`; the planner only uses the index for queries that imply the filter.
 */

const tempDirectories: string[] = [];

function createTempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "pocket-db-"));
  tempDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function names(docs: Array<Record<string, unknown>>): string[] {
  return docs.map((doc) => String(doc.name)).sort();
}

const ACTIVE = { status: { $ne: "archived" } };

describe("partial indexes — creation", () => {
  it("reports the filter in the result and in getIndexes()", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");

    const result = items.createIndex("owner", { type: "string", partialFilterExpression: ACTIVE });

    assert.deepEqual(result.partialFilterExpression, ACTIVE);
    assert.deepEqual(items.getIndexes(), [
      { name: "owner", type: "string", unique: false, partialFilterExpression: ACTIVE }
    ]);

    db.close();
  });

  it("omits partialFilterExpression for ordinary indexes", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");

    const result = items.createIndex("owner", { type: "string" });

    assert.equal("partialFilterExpression" in result, false);
    assert.deepEqual(items.getIndexes(), [{ name: "owner", type: "string", unique: false }]);

    db.close();
  });

  it("rejects invalid filters", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");
    const create = (partialFilterExpression: unknown) =>
      items.createIndex("owner", { type: "string", partialFilterExpression: partialFilterExpression as never });

    assert.throws(() => create({}), /must not be empty/);
    assert.throws(() => create(null), /must be a query object/);
    assert.throws(() => create([{ a: 1 }]), /must be a query object/);
    assert.throws(() => create({ name: /^a/ }), /RegExp/);
    assert.throws(() => create({ name: { $regex: /^a/ } }), /RegExp/);
    assert.throws(() => create({ a: undefined }), /undefined/);
    assert.throws(() => create({ a: { $bogus: 1 } }));
    assert.equal(items.existsIndex("owner"), false, "a rejected definition must not leave an index behind");

    db.close();
  });

  it("accepts a string $regex with $options", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");

    items.createIndex("owner", {
      type: "string",
      partialFilterExpression: { name: { $regex: "^a", $options: "i" } }
    });
    items.insertMany([{ name: "Ann", owner: "o" }, { name: "Bob", owner: "o" }]);

    assert.deepEqual(names(items.find({ owner: "o", name: { $regex: "^a", $options: "i" } }).toArray()), ["Ann"]);

    db.close();
  });

  it("is idempotent for the same filter and throws for a different or missing one", () => {
    const path = join(createTempDirectory(), "test.pdb");
    const db = pocketDb({ path });
    const items = db.collection("items");

    items.createIndex("owner", { type: "string", partialFilterExpression: { a: 1, b: 2 } });
    const sizeBefore = db.stats().sizeOnDisk;

    // Same filter, different key order: same index, nothing appended.
    items.createIndex("owner", { type: "string", partialFilterExpression: { b: 2, a: 1 } });
    assert.equal(db.stats().sizeOnDisk, sizeBefore);

    assert.throws(
      () => items.createIndex("owner", { type: "string", partialFilterExpression: { a: 2 } }),
      /different partialFilterExpression/
    );
    assert.throws(() => items.createIndex("owner", { type: "string" }), /already exists/);

    items.createIndex("plain", { type: "string" });
    assert.throws(
      () => items.createIndex("plain", { type: "string", partialFilterExpression: { a: 1 } }),
      /without a partialFilterExpression/
    );

    db.close();
  });
});

describe("partial indexes — queries", () => {
  it("returns the same results with and without the index", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");
    items.insertMany([
      { name: "a", owner: "x", status: "open" },
      { name: "b", owner: "x", status: "archived" },
      { name: "c", owner: "y", status: "open" },
      { name: "d", owner: "x" }
    ]);
    const queries = [
      { owner: "x" },
      { owner: "x", ...ACTIVE },
      { owner: { $in: ["x", "y"] }, ...ACTIVE },
      { $and: [{ owner: "x" }, ACTIVE] },
      { owner: "x", status: "archived" }
    ];
    const before = queries.map((query) => names(items.find(query).toArray()));

    items.createIndex("owner", { type: "string", partialFilterExpression: ACTIVE });

    assert.deepEqual(queries.map((query) => names(items.find(query).toArray())), before);

    db.close();
  });

  it("keeps documents out of and moves them in and out of the index as they change", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");
    items.createIndex("owner", { type: "string", partialFilterExpression: ACTIVE });
    const { insertedId } = items.insertOne({ name: "a", owner: "x", status: "archived" });

    // Excluded by the filter, but a query that does not use the index still sees it.
    assert.deepEqual(names(items.find({ owner: "x" }).toArray()), ["a"]);
    assert.deepEqual(names(items.find({ owner: "x", ...ACTIVE }).toArray()), []);

    items.updateOne(insertedId, { $set: { status: "open" } });
    assert.deepEqual(names(items.find({ owner: "x", ...ACTIVE }).toArray()), ["a"]);

    items.updateOne(insertedId, { $set: { status: "archived" } });
    assert.deepEqual(names(items.find({ owner: "x", ...ACTIVE }).toArray()), []);
    assert.deepEqual(names(items.find({ owner: "x" }).toArray()), ["a"]);

    db.close();
  });

  it("persists the filter and rebuilds the partial index on reopen and after compact()", () => {
    const path = join(createTempDirectory(), "test.pdb");
    const first = pocketDb({ path });
    first.collection("items").createIndex("owner", { type: "string", partialFilterExpression: ACTIVE });
    first.collection("items").insertMany([
      { name: "a", owner: "x", status: "open" },
      { name: "b", owner: "x", status: "archived" }
    ]);
    first.close();

    const second = pocketDb({ path });
    const items = second.collection("items");
    assert.deepEqual(items.getIndexes()[0].partialFilterExpression, ACTIVE);
    assert.deepEqual(names(items.find({ owner: "x", ...ACTIVE }).toArray()), ["a"]);

    second.compact();
    assert.deepEqual(items.getIndexes()[0].partialFilterExpression, ACTIVE);
    assert.deepEqual(names(items.find({ owner: "x", ...ACTIVE }).toArray()), ["a"]);
    second.close();

    const third = pocketDb({ path });
    assert.deepEqual(third.collection("items").getIndexes()[0].partialFilterExpression, ACTIVE);
    third.close();
  });

  it("works for number indexes, including multikey", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");
    items.insertMany([
      { name: "a", scores: [10, 90], kind: "x" },
      { name: "b", scores: [95], kind: "y" }
    ]);
    items.createIndex("scores", { type: "number", partialFilterExpression: { kind: "x" } });

    assert.deepEqual(names(items.find({ scores: { $gt: 50 }, kind: "x" }).toArray()), ["a"]);
    assert.deepEqual(names(items.find({ scores: { $gt: 50 } }).toArray()), ["a", "b"]);

    db.close();
  });
});

describe("partial indexes — unique", () => {
  it("scopes the uniqueness constraint to documents matching the filter", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const users = db.collection("users");
    users.createIndex("email", {
      type: "string",
      unique: true,
      partialFilterExpression: { deletedAt: { $exists: false } }
    });

    users.insertOne({ name: "a", email: "e@x", deletedAt: 1 });
    users.insertOne({ name: "b", email: "e@x", deletedAt: 2 }); // both deleted: not constrained
    const { insertedId } = users.insertOne({ name: "c", email: "e@x" });

    assert.throws(() => users.insertOne({ name: "d", email: "e@x" }), /unique index "email"/);

    // Moving a document into the filter subjects it to the constraint.
    assert.throws(() => users.updateOne({ name: "a" }, { $unset: { deletedAt: true } }), /unique index "email"/);

    users.deleteOne(insertedId);
    users.insertOne({ name: "e", email: "e@x" });

    db.close();
  });

  it("only checks existing duplicates among matching documents when created", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const users = db.collection("users");
    users.insertMany([
      { name: "a", email: "e@x", deletedAt: 1 },
      { name: "b", email: "e@x", deletedAt: 2 },
      { name: "c", email: "e@x" }
    ]);

    // Only "c" matches: no conflict.
    users.createIndex("email", {
      type: "string",
      unique: true,
      partialFilterExpression: { deletedAt: { $exists: false } }
    });
    assert.equal(users.existsIndex("email"), true);

    // "a" and "b" both match and share a value: conflict, nothing is created.
    const other = db.collection("other");
    other.insertMany([{ name: "a", email: "e@x" }, { name: "b", email: "e@x" }, { name: "c", email: "e@x" }]);
    assert.throws(
      () =>
        other.createIndex("email", {
          type: "string",
          unique: true,
          partialFilterExpression: { name: { $in: ["a", "b"] } }
        }),
      /share the same value/
    );
    assert.equal(other.existsIndex("email"), false);

    db.close();
  });
});

describe("partial index planner rule (isFilterImpliedBy)", () => {
  const implied = (filter: object, query: object) =>
    isFilterImpliedBy(compilePartialFilter(filter).compiled, compileQuery(query as never));

  it("requires every filter condition to appear in the query", () => {
    assert.equal(implied({ status: "open" }, { status: "open", owner: "x" }), true);
    assert.equal(implied({ status: "open" }, { owner: "x" }), false);
    assert.equal(implied({ status: "open", kind: "a" }, { status: "open" }), false);
  });

  it("compares operators structurally, not semantically", () => {
    assert.equal(implied({ status: { $ne: "archived" } }, { status: { $ne: "archived" } }), true);
    assert.equal(implied({ status: { $ne: "archived" } }, { status: "open" }), false);
    assert.equal(implied({ status: "a" }, { status: { $in: ["a"] } }), false);
    assert.equal(implied({ n: { $gt: 5 } }, { n: { $gt: 10 } }), false, "a narrower range is not recognised");
    assert.equal(implied({ n: { $gt: 5 } }, { n: { $gt: 5, $lt: 9 } }), true);
  });

  it("looks inside top-level $and, but never inside $or / $nor", () => {
    assert.equal(implied({ status: "open" }, { $and: [{ owner: "x" }, { status: "open" }] }), true);
    assert.equal(implied({ status: "open" }, { $or: [{ status: "open" }, { owner: "x" }] }), false);
    assert.equal(implied({ status: "open" }, { $nor: [{ status: "closed" }] }), false);
  });

  it("matches $or conjuncts of the filter by structural identity", () => {
    const filter = { $or: [{ a: 1 }, { b: 2 }] };

    assert.equal(implied(filter, { $or: [{ a: 1 }, { b: 2 }], c: 3 }), true);
    assert.equal(implied(filter, { $or: [{ a: 1 }], c: 3 }), false);
  });

  it("compares regular expressions by source and flags", () => {
    assert.equal(implied({ n: { $regex: "^a", $options: "i" } }, { n: { $regex: /^a/i } }), true);
    assert.equal(implied({ n: { $regex: "^a", $options: "i" } }, { n: { $regex: /^a/ } }), false);
  });

  it("partialFiltersEqual ignores key order", () => {
    assert.equal(partialFiltersEqual({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 }), true);
    assert.equal(partialFiltersEqual({ a: 1 }, { a: 2 }), false);
    assert.equal(partialFiltersEqual(undefined, undefined), true);
    assert.equal(partialFiltersEqual(undefined, { a: 1 }), false);
  });

  it("the planner uses a partial index only when the query implies the filter", () => {
    const primary = new InMemoryPrimaryIndex();
    const manager = new IndexManager();
    manager.createIndex("owner", "string", false, { status: "open" });
    const documents = [
      { owner: "x", status: "open" },
      { owner: "x", status: "closed" }
    ];
    documents.forEach((document, position) => {
      primary.set(`id${position}`, position);
      manager.addDocument(document, { id: `id${position}`, offset: position });
    });

    const withFilter = manager.plan(compileQuery({ owner: "x", status: "open" }), primary);
    assert.equal(withFilter.usedIndex?.field, "owner");
    assert.deepEqual(withFilter.candidates.map((candidate) => candidate.id), ["id0"]);

    const withoutFilter = manager.plan(compileQuery({ owner: "x" }), primary);
    assert.equal(withoutFilter.usedIndex, undefined, "the index lacks id1, so it must not be used");
    assert.equal(withoutFilter.candidates.length, 2);
  });
});
