import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { pocketDb, type Collection, type Database } from "../src/index.js";
import { matchesQuery, updateDocument, type DocumentRecord, type Query, type UpdateExpression } from "../src/search/index.js";
import { CREATE_INDEX_OPERATION, TRANSACTION_BEGIN_OPERATION } from "../src/storage/constants.js";
import { FileStorage } from "../src/storage/file-storage.js";
import { encodeCreateIndexPayload, type CreateIndexOperation } from "../src/storage/index-operation.js";

/** Dot notation (ADR 0027): queries, updates, sort, distinct and indexes. */

const tempDirectories: string[] = [];
let warnings: string[] = [];

function createPath(): string {
  const directory = mkdtempSync(join(tmpdir(), "pocket-db-"));
  tempDirectories.push(directory);
  return join(directory, "test.pdb");
}

/** Opens `path`, runs `body`, closes the database whatever happens. */
function session<T>(path: string, body: (db: Database) => T): T {
  const db = pocketDb(path);
  try {
    return body(db);
  } finally {
    db.close();
  }
}

/** Sorted `n` values of the documents matching `query`. */
function numbers(collection: Collection, query: Record<string, unknown> = {}): unknown[] {
  return collection.find(query).toArray().map((document) => document.n).sort();
}

beforeEach(() => {
  warnings = [];
  mock.method(console, "warn", (message: string) => warnings.push(message));
});

afterEach(() => {
  mock.restoreAll();
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("dot notation in queries", () => {
  const order: DocumentRecord = {
    address: { city: "Paris", geo: { lat: 48 } },
    nothing: null,
    items: [
      { sku: "a", price: 3, tags: ["x", "y"] },
      { sku: "b", price: 8 },
      "loose",
      [{ sku: "hidden" }]
    ],
    empty: []
  };

  const matching: Query[] = [
    { "address.city": "Paris" },
    { "address.geo.lat": { $gte: 48 } },
    { "address.geo": { lat: 48 } },
    { "address.city": { $regex: "^par", $options: "i" } },
    { "address.city": { $type: "string" } },
    { "address.zip": { $exists: false } },
    { "address.zip": { $ne: "75001" } },
    { "address.city.name": { $exists: false } },
    { "nothing.at.all": { $exists: false } },
    { nothing: null },
    // A position in an array
    { "items.0.sku": "a" },
    { "items.0.tags.1": "y" },
    { "items.2": "loose" },
    { "items.9.sku": { $exists: false } },
    // Any object of an array
    { "items.sku": "b" },
    { "items.tags": "x" },
    { "items.price": { $gt: 4, $lt: 6 } },
    { "items.sku": { $regex: "^b$" } },
    { "items.sku": { $in: ["z", "b"] } },
    { "items.sku": { $nin: ["z"] } },
    { "items.price": { $not: { $gt: 10 } } },
    { "items.price": { $exists: true } },
    { "items.price": { $type: "number" } },
    { "empty.sku": { $exists: false } },
    { $or: [{ "address.city": "Lyon" }, { "items.sku": "a" }] }
  ];

  const notMatching: Query[] = [
    { "address.city": "Lyon" },
    { "address.city": { $exists: false } },
    { "address.zip": "75001" },
    // null does not match a missing field, as for a plain name
    { "address.zip": null },
    { "items.0.sku": "b" },
    // $ne / $nin / $not negate the search in the whole array
    { "items.sku": { $ne: "b" } },
    { "items.sku": { $nin: ["b"] } },
    { "items.price": { $not: { $gt: 4 } } },
    { "items.price": { $exists: false } },
    // An array directly inside an array is not searched
    { "items.sku": "hidden" },
    { "empty.sku": { $exists: true } }
  ];

  for (const query of matching) {
    it(`matches ${JSON.stringify(query)}`, () => assert.equal(matchesQuery(query, order), true));
  }

  for (const query of notMatching) {
    it(`does not match ${JSON.stringify(query)}`, () => assert.equal(matchesQuery(query, order), false));
  }

  it("prefers a literal key equal to the whole name", () => {
    const document = { "address.city": "Lyon", address: { city: "Paris" } };
    assert.equal(matchesQuery({ "address.city": "Lyon" }, document), true);
    assert.equal(matchesQuery({ "address.city": "Paris" }, document), false);
  });

  it("only reads own properties", () => {
    for (const field of ["a.constructor", "a.__proto__", "a.b.length", "constructor.name", "list.length"]) {
      assert.equal(matchesQuery({ [field]: { $exists: true } }, { a: { b: "text" }, list: [1] }), false, field);
    }
  });

  it("refuses unknown operators at the top level", () => {
    assert.throws(() => matchesQuery({ $orr: [] } as never, {}), /Unsupported query operator: \$orr/);
    assert.throws(() => matchesQuery({ $not: { n: 1 } } as never, {}), /use \$nor/);
    assert.throws(() => matchesQuery({ $and: [{ $foo: 1 }] } as never, {}), /Unsupported query operator: \$foo/);
  });
});

describe("dot notation in updates", () => {
  const document: DocumentRecord = {
    name: "Ada",
    address: { city: "Paris", zip: "75001" },
    items: [{ sku: "a", qty: 1 }, { sku: "b", qty: 2 }],
    tags: ["x"],
    count: 5,
    nothing: null
  };

  /** Applies `update` and returns only the `fields` of the result; checks that the source is untouched. */
  function updated(update: UpdateExpression, ...fields: string[]): unknown[] {
    const before = structuredClone(document);
    const result = updateDocument(document, update);
    assert.deepEqual(document, before, "the source document must not be modified");
    return fields.map((field) => result[field]);
  }

  it("changes one nested field and keeps the others", () => {
    assert.deepEqual(updated({ $set: { "address.city": "Lyon" } }, "address"), [{ city: "Lyon", zip: "75001" }]);
    assert.deepEqual(updated({ $unset: { "address.zip": 1 } }, "address"), [{ city: "Paris" }]);
  });

  it("creates the missing parents", () => {
    assert.deepEqual(
      updated(
        {
          $set: { "a.b.c": true },
          $inc: { "stats.views": 1 },
          $max: { "stats.best": 7 },
          $push: { "log.entries": "x" },
          $addToSet: { "log.entries": "y" },
          $currentDate: { "log.at": { $type: "timestamp" } }
        },
        "a", "stats"
      ),
      [{ b: { c: true } }, { views: 1, best: 7 }]
    );
    const [log] = updated({ $push: { "log.entries": "x" }, $addToSet: { "log.entries": "y" } }, "log");
    assert.deepEqual(log, { entries: ["x", "y"] });
  });

  it("addresses an array element by position", () => {
    assert.deepEqual(updated({ $inc: { "items.1.qty": 10 } }, "items"), [[{ sku: "a", qty: 1 }, { sku: "b", qty: 12 }]]);
    assert.deepEqual(updated({ $set: { "tags.0": "z" } }, "tags"), [["z"]]);
    assert.deepEqual(updated({ $set: { "tags.1": "end" } }, "tags"), [["x", "end"]]);
    // The other elements keep their position, like MongoDB.
    assert.deepEqual(updated({ $unset: { "items.0": 1 } }, "items"), [[null, { sku: "b", qty: 2 }]]);
    assert.deepEqual(updated({ $unset: { "items.0.qty": 1 } }, "items"), [[{ sku: "a" }, { sku: "b", qty: 2 }]]);
  });

  it("applies array operators to a nested array", () => {
    const source = { post: { tags: ["a", "b", "c"], scores: [1, 5, 9] } };
    const apply = (update: UpdateExpression): unknown => updateDocument(source, update).post;

    assert.deepEqual(apply({ $pop: { "post.tags": 1 } }), { tags: ["a", "b"], scores: [1, 5, 9] });
    assert.deepEqual(apply({ $pull: { "post.scores": { $gt: 4 } } }), { tags: ["a", "b", "c"], scores: [1] });
    assert.deepEqual(apply({ $pull: { "post.tags": "a" } }), { tags: ["b", "c"], scores: [1, 5, 9] });
    assert.deepEqual(apply({ $pullAll: { "post.tags": ["a", "c"] } }), { tags: ["b"], scores: [1, 5, 9] });
  });

  it("renames from and to a path", () => {
    assert.deepEqual(updated({ $rename: { "address.zip": "zip" } }, "address", "zip"), [{ city: "Paris" }, "75001"]);
    assert.deepEqual(updated({ $rename: { name: "author.name" } }, "name", "author"), [undefined, { name: "Ada" }]);
    assert.deepEqual(updated({ $rename: { "address.none": "zip" } }, "address", "zip"), [document.address, undefined]);
  });

  it("does nothing when the path to $unset does not exist", () => {
    for (const field of ["address.none", "none.city", "count.x", "nothing.x", "tags.9"]) {
      assert.deepEqual(updateDocument(document, { $unset: { [field]: 1 } }), document, field);
    }
  });

  it("updates a literal dotted key in place, and can turn it into a path", () => {
    const legacy = { "a.b": 1 };
    assert.deepEqual(updateDocument(legacy, { $inc: { "a.b": 1 } }), { "a.b": 2 });
    assert.deepEqual(updateDocument(legacy, { $unset: { "a.b": 1 } }), {});
    assert.deepEqual(updateDocument(legacy, { $unset: { "a.b": 1 }, $set: { "a.b": 1 } }), { a: { b: 1 } });
  });

  const refused: Array<[UpdateExpression, RegExp]> = [
    [{ $set: { "count.x": 1 } }, /"count" holds a number, not an object/],
    [{ $set: { "nothing.x": 1 } }, /"nothing" holds null, not an object/],
    [{ $set: { "address.city.x": 1 } }, /"address\.city" holds a string/],
    [{ $set: { "items.qty": 0 } }, /"items" is an array.*"items\.0\.qty"/],
    [{ $inc: { "items.qty": 1 } }, /"items" is an array/],
    [{ $unset: { "items.qty": 1 } }, /"items" is an array/],
    [{ $set: { "tags.5": "z" } }, /position 5 is past the end of "tags" \(1 element/],
    [{ $set: { "items.$.qty": 1 } }, /positional operators \("\$"\)/],
    [{ $set: { "items.$[].qty": 1 } }, /positional operators/],
    [{ $set: { "address..city": 1 } }, /empty name/],
    [{ $set: { "address.": 1 } }, /empty name/],
    [{ $set: { "__proto__.polluted": 1 } }, /__proto__/],
    [{ $set: { "address.__proto__.polluted": 1 } }, /__proto__/],
    [{ $inc: { "address.city": 1 } }, /expected an existing number field/],
    [{ $push: { "address.city": 1 } }, /expected an existing array field/],
    [{ $pop: { "address.none": 1 } }, /expected an existing array field/],
    [{ $rename: { address: "address.old" } }, /on the same path/],
    [{ $rename: { "address.city": "address" } }, /on the same path/]
  ];

  for (const [update, message] of refused) {
    it(`refuses ${JSON.stringify(update)}`, () => {
      assert.throws(() => updateDocument(document, update), message);
    });
  }

  it("never reaches Object.prototype", () => {
    assert.deepEqual(updateDocument({}, { $set: { "constructor.prototype.polluted": 1 } }), {
      constructor: { prototype: { polluted: 1 } }
    });
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });
});

describe("dot notation through the collection API", () => {
  const people = [
    { n: 1, address: { city: "Paris", floor: 3 }, items: [{ price: 3 }, { price: 8 }] },
    { n: 2, address: { city: "Lyon", floor: 1 }, items: [{ price: 5 }] },
    { n: 3, address: { city: "Paris" }, items: [] },
    { n: 4 }
  ];

  it("finds, counts, updates and deletes by nested field, and persists the result", () => {
    const path = createPath();

    session(path, (db) => {
      const users = db.collection("users");
      users.insertMany(people);

      assert.deepEqual(numbers(users, { "address.city": "Paris" }), [1, 3]);
      assert.equal(users.countDocuments({ "items.price": { $gt: 4 } }), 2);
      assert.equal(users.updateMany({ "address.city": "Paris" }, { $inc: { "address.floor": 1 } }).modifiedCount, 2);
      assert.equal(users.deleteMany({ "address.city": "Lyon" }).deletedCount, 1);
      assert.equal(users.replaceOne(users.findOne({ n: 4 })!._id as string, { n: 4, address: { city: "Nice" } }).modifiedCount, 1);
    });

    session(path, (db) => {
      const users = db.collection("users");
      assert.deepEqual(users.findOne({ "address.floor": 4 })?.address, { city: "Paris", floor: 4 });
      assert.deepEqual(numbers(users, { "address.floor": 1 }), [3]);
      assert.deepEqual(numbers(users, { "address.city": "Nice" }), [4]);
    });
  });

  it("sorts on a nested field, missing values first", () => {
    session(createPath(), (db) => {
      const users = db.collection("users");
      users.insertMany(people);
      const sorted = users.find().sort({ "address.floor": 1, n: 1 }).toArray().map((user) => user.n);
      assert.deepEqual(sorted, [3, 4, 2, 1]);
      assert.deepEqual(users.find({ n: { $lt: 3 } }).sort({ "items.0.price": -1 }).toArray().map((user) => user.n), [2, 1]);
      assert.throws(() => users.find().sort({ "items.price": 1 }).toArray(), /array sort is not supported/);
    });
  });

  it("returns the distinct values of a nested field", () => {
    session(createPath(), (db) => {
      const users = db.collection("users");
      users.insertMany(people);
      assert.deepEqual(users.distinct("address.city").sort(), ["Lyon", "Paris"]);
      assert.deepEqual(users.distinct("items.price").sort(), [3, 5, 8]);
      assert.throws(() => users.distinct("items.price", {}, { limit: 2 }), /Too many distinct values/);
    });
  });

  it("does not modify the cached version of a document when an update is refused", () => {
    session(createPath(), (db) => {
      const users = db.collection("users");
      users.enableCache(1024 * 1024);
      const { insertedId } = users.insertOne({ address: { city: "Paris" }, count: "text" });

      assert.throws(() => users.updateOne(insertedId, { $set: { "address.city": "Lyon" }, $inc: { count: 1 } }));
      assert.deepEqual(users.findOne({ _id: insertedId })?.address, { city: "Paris" });
    });
  });

  it("uses an index on a path, kept up to date by updates, reopen and compact()", () => {
    const path = createPath();

    const check = (users: Collection): void => {
      assert.deepEqual(numbers(users, { "address.city": "Paris" }), [3]);
      assert.deepEqual(numbers(users, { "address.city": "Nice" }), [1]);
      assert.deepEqual(numbers(users, { "items.price": { $gt: 4, $lt: 6 } }), [1, 2]);
    };

    session(path, (db) => {
      const users = db.collection("users");
      users.createIndex("address.city", { type: "string" });
      users.insertMany(people);
      users.createIndex("items.price", { type: "number" });
      users.updateOne({ n: 1 }, { $set: { "address.city": "Nice" } });
      check(users);
      db.compact();
      check(users);
      assert.deepEqual(users.getIndexes().map((index) => index.name).sort(), ["address.city", "items.price"]);
    });

    session(path, (db) => check(db.collection("users")));
  });

  it("reads only the candidates of the index", () => {
    session(createPath(), (db) => {
      const users = db.collection("users");
      users.insertMany(Array.from({ length: 200 }, (_, n) => ({ n, address: { city: n === 7 ? "Paris" : "Lyon" } })));
      users.createIndex("address.city", { type: "string" });
      const { candidates } = (users as any).indexManager.plan(
        { type: "field", field: "address.city", path: ["address", "city"], operators: [{ type: "eq", value: "Paris" }] },
        (users as any).primaryIndex
      );
      assert.equal(candidates.length, 1);
    });
  });

  it("enforces a unique index on a path", () => {
    session(createPath(), (db) => {
      const users = db.collection("users");
      users.createIndex("contact.email", { type: "string", unique: true });
      users.insertOne({ n: 1, contact: { email: "a@x.io" } });
      const { insertedId } = users.insertOne({ n: 2, contact: { email: "b@x.io" } });

      assert.throws(() => users.insertOne({ contact: { email: "a@x.io" } }), /value "a@x\.io" for unique index "contact\.email"/);
      assert.throws(() => users.updateOne(insertedId, { $set: { "contact.email": "a@x.io" } }), /unique index/);
      assert.throws(() => users.insertMany([{ contact: { email: "c" } }, { contact: { email: "c" } }]), /unique index/);
      users.updateOne(insertedId, { $set: { "contact.phone": "1" } });
      assert.equal(users.countDocuments(), 2);
    });
  });

  it("uses a path in a partial filter", () => {
    session(createPath(), (db) => {
      const users = db.collection("users");
      users.createIndex("n", { type: "number", unique: true, partialFilterExpression: { "state.active": true } });
      users.insertMany([{ n: 1, state: { active: true } }, { n: 1, state: { active: false } }, { n: 1 }]);
      assert.throws(() => users.insertOne({ n: 1, state: { active: true } }), /unique index/);
      assert.equal(users.countDocuments({ n: 1, "state.active": true }), 1);
    });
  });
});

describe("files written before dot notation", () => {
  /** Two documents sharing a nested e-mail, and an index record 0.3.1 accepted without enforcing it. */
  function createLegacyFile(index: Partial<CreateIndexOperation>, abandonedBatch = false): string {
    const path = createPath();
    const collectionId = session(path, (db) => {
      const users = db.collection("users");
      users.insertMany([
        { n: 1, name: "same", contact: { email: "a@x.io" } },
        { n: 2, name: "same", contact: { email: "a@x.io" } }
      ]);
      return (users as any).id as Buffer;
    });

    const storage = FileStorage.open(path);
    if (abandonedBatch) {
      storage.appendOperation(TRANSACTION_BEGIN_OPERATION, Buffer.alloc(0));
    }
    storage.appendOperation(
      CREATE_INDEX_OPERATION,
      encodeCreateIndexPayload({ collectionId, field: "contact.email", type: "string", unique: true, ...index })
    );
    storage.close();
    return path;
  }

  it("opens with a warning when a unique index on a path holds duplicates", () => {
    const path = createLegacyFile({});

    session(path, (db) => {
      const users = db.collection("users");
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /unique index on "contact\.email"/);
      assert.deepEqual(numbers(users, { "contact.email": "a@x.io" }), [1, 2]);
      assert.throws(() => users.insertOne({ contact: { email: "a@x.io" } }), /unique index/);

      users.updateOne({ n: 2 }, { $set: { "contact.email": "b@x.io" } });
    });

    warnings = [];
    session(path, () => assert.deepEqual(warnings, []));
  });

  it("opens with a warning when only the partial filter uses a path", () => {
    const path = createLegacyFile({ field: "name", partialFilterExpression: { "contact.email": "a@x.io" } });
    session(path, (db) => assert.equal(db.collection("users").countDocuments(), 2));
    assert.match(warnings.join("\n"), /unique index on "name"/);
  });

  it("does not delete these duplicates after an abandoned batch", () => {
    const path = createLegacyFile({}, true);
    session(path, (db) => assert.deepEqual(numbers(db.collection("users")), [1, 2]));
    assert.match(warnings.join("\n"), /unique index on "contact\.email"/);
  });

  it("still fails for a unique index that does not use a path", () => {
    const path = createLegacyFile({ field: "name" });
    assert.throws(() => pocketDb(path), /share the same value/);
  });

  it("opens a file whose partial filter holds an unknown operator, but refuses a new one", () => {
    const filter = { $not: { n: 1 } } as never;
    const path = createLegacyFile({ field: "name", unique: false, partialFilterExpression: filter });

    session(path, (db) => {
      const users = db.collection("users");
      const sizeBefore = statSync(path).size;
      assert.equal(users.countDocuments({ name: "same" }), 2);
      assert.throws(() => users.createIndex("n", { type: "number", partialFilterExpression: filter }), /\$not/);
      assert.equal(users.existsIndex("n"), false);
      assert.equal(statSync(path).size, sizeBefore);
      users.dropIndex("name");
    });
  });
});
