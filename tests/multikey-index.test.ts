import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { pocketDb } from "../src/index.js";
import { IndexManager, InMemoryPrimaryIndex, NumberIndex, StringIndex } from "../src/indexes/index.js";
import { compileQuery } from "../src/search/index.js";

/**
 * Multikey indexing: an array-valued field is indexed once per distinct
 * element of the index's type, so "tags contains X" is answered by the index.
 * Multikey is automatic — there is no option and nothing extra in `idx1`.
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

describe("multikey indexes — queries", () => {
  it("answers { field: value } for array fields through a string index", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");
    items.insertMany([
      { name: "a", tags: ["red", "blue"] },
      { name: "b", tags: ["blue"] },
      { name: "c", tags: ["green"] },
      { name: "d", tags: "blue" },
      { name: "e", tags: [] },
      { name: "f" }
    ]);
    items.createIndex("tags", { type: "string" });

    assert.deepEqual(names(items.find({ tags: "blue" }).toArray()), ["a", "b", "d"]);
    assert.deepEqual(names(items.find({ tags: { $in: ["green", "red"] } }).toArray()), ["a", "c"]);
    assert.deepEqual(names(items.find({ tags: "missing" }).toArray()), []);

    db.close();
  });

  it("answers range predicates over array elements through a number index", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");
    items.insertMany([
      { name: "a", scores: [10, 95] },
      { name: "b", scores: [50, 60] },
      { name: "c", scores: 99 },
      { name: "d", scores: [] }
    ]);
    items.createIndex("scores", { type: "number" });

    assert.deepEqual(names(items.find({ scores: { $gt: 90 } }).toArray()), ["a", "c"]);
    assert.deepEqual(names(items.find({ scores: { $lte: 10 } }).toArray()), ["a"]);
    assert.deepEqual(names(items.find({ scores: 60 }).toArray()), ["b"]);
    assert.deepEqual(names(items.find({ scores: { $in: [10, 99] } }).toArray()), ["a", "c"]);

    db.close();
  });

  it("returns a document once even when several of its elements match", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");
    items.insertOne({ name: "a", tags: ["x", "y", "x"] });
    items.createIndex("tags", { type: "string" });

    assert.equal(items.find({ tags: { $in: ["x", "y"] } }).toArray().length, 1);
    assert.equal(items.find({ tags: "x" }).count(), 1);

    db.close();
  });

  it("ignores elements of another type and still finds them without a type-matching index", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");
    items.insertMany([
      { name: "a", mixed: ["x", 1, null, [2], { k: 1 }] },
      { name: "b", mixed: ["y"] }
    ]);
    items.createIndex("mixed", { type: "string" });

    assert.deepEqual(names(items.find({ mixed: "x" }).toArray()), ["a"]);
    // Operands the string index cannot answer must fall back to a scan, not to "no match".
    assert.deepEqual(names(items.find({ mixed: 1 }).toArray()), ["a"]);
    assert.deepEqual(names(items.find({ mixed: null }).toArray()), ["a"]);
    assert.deepEqual(names(items.find({ mixed: [2] }).toArray()), ["a"]);
    assert.deepEqual(names(items.find({ mixed: { $in: ["y", 1] } }).toArray()), ["a", "b"]);

    db.close();
  });

  it("indexes documents inserted before and after the index exists", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");
    items.insertOne({ name: "before", tags: ["t"] });
    items.createIndex("tags", { type: "string" });
    items.insertOne({ name: "after", tags: ["t", "u"] });

    assert.deepEqual(names(items.find({ tags: "t" }).toArray()), ["after", "before"]);
    assert.deepEqual(names(items.find({ tags: "u" }).toArray()), ["after"]);

    db.close();
  });
});

describe("multikey indexes — maintenance", () => {
  it("removes old elements and adds new ones on update, replace and delete", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");
    items.createIndex("tags", { type: "string" });
    const { insertedId } = items.insertOne({ name: "a", tags: ["x", "y"] });

    items.updateOne(insertedId, { $push: { tags: "z" } });
    assert.deepEqual(names(items.find({ tags: "z" }).toArray()), ["a"]);

    items.updateOne(insertedId, { $pull: { tags: "x" } });
    assert.deepEqual(names(items.find({ tags: "x" }).toArray()), []);
    assert.deepEqual(names(items.find({ tags: "y" }).toArray()), ["a"]);

    items.replaceOne(insertedId, { name: "a", tags: ["w"] });
    assert.deepEqual(names(items.find({ tags: "y" }).toArray()), []);
    assert.deepEqual(names(items.find({ tags: "w" }).toArray()), ["a"]);

    items.updateOne(insertedId, { $set: { tags: "scalar" } });
    assert.deepEqual(names(items.find({ tags: "w" }).toArray()), []);
    assert.deepEqual(names(items.find({ tags: "scalar" }).toArray()), ["a"]);

    items.deleteOne(insertedId);
    assert.deepEqual(items.find({ tags: "scalar" }).toArray(), []);

    db.close();
  });

  it("rebuilds multikey entries on reopen and after compact()", () => {
    const path = join(createTempDirectory(), "test.pdb");
    const first = pocketDb({ path });
    first.collection("items").createIndex("tags", { type: "string" });
    first.collection("items").insertMany([
      { name: "a", tags: ["x", "y"] },
      { name: "b", tags: ["y"] }
    ]);
    first.close();

    const second = pocketDb({ path });
    const items = second.collection("items");
    assert.deepEqual(names(items.find({ tags: "y" }).toArray()), ["a", "b"]);

    second.compact();
    assert.deepEqual(names(items.find({ tags: "x" }).toArray()), ["a"]);
    assert.deepEqual(names(items.find({ tags: "y" }).toArray()), ["a", "b"]);
    second.close();
  });

  it("keeps the number index sorted list consistent when elements disappear", () => {
    const index = new NumberIndex("scores");
    index.add({ scores: [3, 1, 2] }, { id: "a", offset: 1 });
    index.add({ scores: [2] }, { id: "b", offset: 2 });

    index.remove("a");

    const range = (predicate: { $gte?: number }) =>
      index
        .scan({ type: "field", field: "scores", operators: [{ type: "gte", value: predicate.$gte ?? 0 }] })
        ?.map((candidate) => candidate.id);

    assert.deepEqual(range({ $gte: 0 }), ["b"]);

    index.remove("b");
    assert.deepEqual(range({ $gte: 0 }), []);
  });
});

describe("multikey indexes — unique", () => {
  it("rejects two documents sharing an element", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");
    items.createIndex("tags", { type: "string", unique: true });
    items.insertOne({ name: "a", tags: ["x", "y"] });

    assert.throws(() => items.insertOne({ name: "b", tags: ["z", "y"] }), /unique index "tags"/);
    assert.throws(() => items.insertOne({ name: "c", tags: "x" }), /unique index "tags"/);
    items.insertOne({ name: "d", tags: ["z"] });

    db.close();
  });

  it("allows a document to repeat a value inside its own array and to keep its own values on update", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");
    items.createIndex("tags", { type: "string", unique: true });
    const { insertedId } = items.insertOne({ name: "a", tags: ["x", "x", "y"] });

    items.updateOne(insertedId, { $push: { tags: "z" } });
    items.replaceOne(insertedId, { name: "a", tags: ["y", "z", "w"] });

    // "x" was released by the replace.
    items.insertOne({ name: "b", tags: ["x"] });

    db.close();
  });

  it("detects collisions inside an insertMany batch and writes nothing", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");
    items.createIndex("tags", { type: "string", unique: true });

    assert.throws(
      () => items.insertMany([{ name: "a", tags: ["x", "y"] }, { name: "b", tags: ["y"] }]),
      /unique index "tags"/
    );
    assert.equal(items.find().count(), 0);

    db.close();
  });

  it("refuses to create a unique index over documents that share an element", () => {
    const db = pocketDb({ path: join(createTempDirectory(), "test.pdb") });
    const items = db.collection("items");
    items.insertMany([{ name: "a", tags: ["x", "y"] }, { name: "b", tags: ["y"] }]);

    assert.throws(() => items.createIndex("tags", { type: "string", unique: true }), /share the same value/);
    assert.equal(items.existsIndex("tags"), false);

    db.close();
  });
});

describe("multikey indexes — planner", () => {
  function plan(index: StringIndex | NumberIndex, documents: Array<Record<string, unknown>>, query: Record<string, unknown>) {
    const primary = new InMemoryPrimaryIndex();
    const manager = new IndexManager();
    manager.createIndex(index.definition.field, index.definition.type);

    documents.forEach((document, position) => {
      const id = `id${position}`;
      primary.set(id, position);
      manager.addDocument(document as never, { id, offset: position });
    });

    return manager.plan(compileQuery(query as never), primary);
  }

  it("narrows candidates to the documents whose array holds the value", () => {
    const result = plan(
      new StringIndex("tags"),
      [{ tags: ["a", "b"] }, { tags: ["b"] }, { tags: ["c"] }],
      { tags: "b" }
    );

    assert.equal(result.usedIndex?.field, "tags");
    assert.deepEqual(result.candidates.map((candidate) => candidate.id).sort(), ["id0", "id1"]);
  });

  it("does not answer an operand of another type with 'no candidates'", () => {
    const result = plan(new StringIndex("tags"), [{ tags: [1, "a"] }, { tags: ["a"] }], { tags: 1 });

    assert.equal(result.usedIndex, undefined, "falls back to the full scan");
    assert.equal(result.candidates.length, 2);
  });
});
