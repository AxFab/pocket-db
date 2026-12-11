import { existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { pocketDb } from "../src/index.js";

// Tests for Database.cloneToFile() — ADR 0014.

const tempDirectories: string[] = [];

function createTempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "pocket-db-clone-"));
  tempDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Sorts documents by `_id` so two reads can be compared regardless of order. */
function byId<T extends { _id?: unknown }>(documents: T[]): T[] {
  return [...documents].sort((a, b) => String(a._id).localeCompare(String(b._id)));
}

describe("cloneToFile — content", () => {
  it("copies every live document, collection and index, and nothing dead", () => {
    const directory = createTempDirectory();
    const source = join(directory, "source.pdb");
    const clone = join(directory, "clone.pdb");
    const db = pocketDb({ path: source });
    const users = db.collection("users");
    const posts = db.collection("posts");
    const scratch = db.collection("scratch");

    users.createIndex("age", { type: "number" });
    users.createIndex("email", { type: "string", unique: true });
    const { insertedIds } = users.insertMany([
      { name: "Ada", age: 36, email: "ada@example.com" },
      { name: "Grace", age: 45, email: "grace@example.com" },
      { name: "Linus", age: 21, email: "linus@example.com" }
    ]);
    users.updateOne(insertedIds[0], { $set: { age: 37 } });
    users.deleteOne(insertedIds[2]);
    posts.insertOne({ title: "Hello" });
    scratch.insertOne({ tmp: true });
    scratch.drop();

    const result = db.cloneToFile(clone);
    const expectedUsers = byId(users.find({}).toArray());
    const expectedPosts = byId(posts.find({}).toArray());
    const sourceStats = db.stats();
    db.close();

    assert.equal(result.path, clone);
    assert.equal(result.sizeOnDisk, statSync(clone).size);

    const copy = pocketDb({ path: clone });
    assert.deepEqual(copy.getCollections().sort(), ["posts", "users"]);
    assert.deepEqual(byId(copy.collection("users").find({}).toArray()), expectedUsers);
    assert.deepEqual(byId(copy.collection("posts").find({}).toArray()), expectedPosts);
    assert.deepEqual(copy.collection("users").indexes, [
      { field: "age", type: "number", unique: false },
      { field: "email", type: "string", unique: true }
    ]);
    assert.equal(copy.collection("users").find({ age: 37 }).toArray().length, 1);

    // The clone holds exactly the live records of the source: no dead bytes.
    const copyStats = copy.stats();
    assert.equal(copyStats.deadBytes, 0);
    assert.equal(copyStats.operationCount, result.operationCount);
    assert.equal(copyStats.liveBytes, sourceStats.liveBytes);
    assert.equal(copyStats.documentCount, sourceStats.documentCount);
    copy.close();
  });

  it("produces the same bytes as compacting the source", () => {
    const directory = createTempDirectory();
    const source = join(directory, "source.pdb");
    const clone = join(directory, "clone.pdb");
    const db = pocketDb({ path: source });
    const items = db.collection("items");
    items.createIndex("n", { type: "number" });
    for (let i = 0; i < 50; i++) {
      const { insertedId } = items.insertOne({ n: i });
      if (i % 3 === 0) items.updateOne(insertedId, { $set: { n: i * 10 } });
      if (i % 5 === 0) items.deleteOne(insertedId);
    }

    db.cloneToFile(clone);
    db.compact();
    db.close();

    assert.deepEqual(readFileSync(clone), readFileSync(source));
  });

  it("keeps the source serialization format", () => {
    for (const serialization of ["json", "bson", "amf3"] as const) {
      const directory = createTempDirectory();
      const source = join(directory, "source.pdb");
      const clone = join(directory, "clone.pdb");
      const db = pocketDb({ path: source, serialization });
      db.collection("c").insertOne({ value: 1, nested: { list: [1, "two"] } });
      db.cloneToFile(clone);
      db.close();

      // Header byte 6 is the serialization format (docs/file-format.md).
      assert.equal(readFileSync(clone)[6], readFileSync(source)[6], serialization);
      const copy = pocketDb({ path: clone });
      assert.deepEqual(copy.collection("c").findOne({ value: 1 })?.nested, { list: [1, "two"] }, serialization);
      copy.close();
    }
  });

  it("clones an empty database to a header-only file", () => {
    const directory = createTempDirectory();
    const db = pocketDb({ path: join(directory, "source.pdb") });
    const result = db.cloneToFile(join(directory, "clone.pdb"));
    db.close();

    assert.equal(result.operationCount, 0);
    assert.equal(statSync(join(directory, "clone.pdb")).size, result.sizeOnDisk);
  });
});

describe("cloneToFile — source is untouched", () => {
  it("does not change the source file, its stats or an open cursor", () => {
    const directory = createTempDirectory();
    const source = join(directory, "source.pdb");
    const db = pocketDb({ path: source });
    const items = db.collection("items");
    const { insertedIds } = items.insertMany([{ n: 1 }, { n: 2 }, { n: 3 }]);
    items.deleteOne(insertedIds[1]);
    const before = readFileSync(source);
    const statsBefore = db.stats();
    const cursor = items.find({});

    db.cloneToFile(join(directory, "clone.pdb"));

    assert.deepEqual(readFileSync(source), before);
    assert.deepEqual(db.stats(), statsBefore);
    assert.equal(cursor.toArray().length, 2);

    // The source stays writable after the clone.
    items.insertOne({ n: 4 });
    assert.equal(items.countDocuments(), 3);
    db.close();
  });
});

describe("cloneToFile — destination safety", () => {
  it("refuses an existing destination without overwrite, and leaves it unchanged", () => {
    const directory = createTempDirectory();
    const clone = join(directory, "clone.pdb");
    writeFileSync(clone, "keep me");
    const db = pocketDb({ path: join(directory, "source.pdb") });
    db.collection("c").insertOne({ a: 1 });

    assert.throws(() => db.cloneToFile(clone), /already exists/);
    assert.equal(readFileSync(clone, "utf8"), "keep me");
    db.close();
  });

  it("replaces an existing destination with overwrite: true", () => {
    const directory = createTempDirectory();
    const clone = join(directory, "clone.pdb");
    writeFileSync(clone, "old content");
    const db = pocketDb({ path: join(directory, "source.pdb") });
    db.collection("c").insertOne({ a: 1 });
    db.cloneToFile(clone, { overwrite: true });
    db.close();

    const copy = pocketDb({ path: clone });
    assert.equal(copy.collection("c").countDocuments(), 1);
    copy.close();
  });

  it("refuses the source file itself, even with overwrite", () => {
    const directory = createTempDirectory();
    const source = join(directory, "source.pdb");
    const db = pocketDb({ path: source });
    db.collection("c").insertOne({ a: 1 });
    const before = readFileSync(source);

    assert.throws(() => db.cloneToFile(source, { overwrite: true }), /is the source database file/);
    assert.throws(() => db.cloneToFile(join(directory, ".", "source.pdb"), { overwrite: true }), /is the source database file/);
    assert.deepEqual(readFileSync(source), before);
    db.close();
  });

  it("refuses a symlink or hard link to the source file, even with overwrite", (t) => {
    const directory = createTempDirectory();
    const source = join(directory, "source.pdb");
    const db = pocketDb({ path: source });
    db.collection("c").insertOne({ a: 1 });

    try {
      symlinkSync(source, join(directory, "symlink.pdb"));
      linkSync(source, join(directory, "hardlink.pdb"));
    } catch {
      db.close();
      t.skip("links are not supported here");
      return;
    }

    assert.throws(() => db.cloneToFile(join(directory, "symlink.pdb"), { overwrite: true }), /is the source database file/);
    assert.throws(() => db.cloneToFile(join(directory, "hardlink.pdb"), { overwrite: true }), /is the source database file/);
    assert.equal(db.collection("c").countDocuments(), 1);
    db.close();
  });

  it("refuses a destination that is currently opened by pocket-db, even with overwrite", () => {
    const directory = createTempDirectory();
    const other = join(directory, "other.pdb");
    const otherDb = pocketDb({ path: other });
    otherDb.collection("c").insertOne({ mine: true });
    const db = pocketDb({ path: join(directory, "source.pdb") });

    assert.throws(() => db.cloneToFile(other, { overwrite: true }), /opened by pocket-db/);
    assert.equal(otherDb.collection("c").countDocuments(), 1);
    db.close();
    otherDb.close();
  });

  it("leaves no temporary file behind, on success or on failure", () => {
    const directory = createTempDirectory();
    const db = pocketDb({ path: join(directory, "source.pdb") });
    db.collection("c").insertOne({ a: 1 });
    db.cloneToFile(join(directory, "clone.pdb"));

    // A destination inside a missing directory fails when the temporary file
    // is created; nothing is left behind.
    assert.throws(() => db.cloneToFile(join(directory, "missing", "clone.pdb")));
    db.close();

    assert.deepEqual(readdirSync(directory).sort(), ["clone.pdb", "source.pdb"]);
    assert.equal(existsSync(join(directory, "missing")), false);
  });
});
