import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { matchesQuery } from "../src/search/index.js";
import { updateDocument } from "../src/search/index.js";

/**
 * MongoDB-style array semantics for `$eq`, `$ne`, `$in`, `$nin`, `$gt`, `$gte`,
 * `$lt` and `$lte`: on an array field, an operator matches when any element
 * matches (`$ne`/`$nin` are the exact negations). These semantics are what
 * make multikey indexes sound — see tests/multikey-index.test.ts.
 */
describe("array field query semantics", () => {
  const doc = { tags: ["red", "blue"], scores: [3, 8], mixed: ["a", 5, null], nested: [[1, 2], [3]] };

  it("$eq matches an element of the array", () => {
    assert.equal(matchesQuery({ tags: "red" }, doc), true);
    assert.equal(matchesQuery({ tags: { $eq: "blue" } }, doc), true);
    assert.equal(matchesQuery({ tags: "green" }, doc), false);
  });

  it("$eq still matches the whole array", () => {
    assert.equal(matchesQuery({ tags: ["red", "blue"] }, doc), true);
    assert.equal(matchesQuery({ tags: ["blue", "red"] }, doc), false);
  });

  it("$eq matches elements of any scalar type, including null", () => {
    assert.equal(matchesQuery({ mixed: 5 }, doc), true);
    assert.equal(matchesQuery({ mixed: null }, doc), true);
    assert.equal(matchesQuery({ mixed: "a" }, doc), true);
  });

  it("matches nested arrays only one level deep", () => {
    assert.equal(matchesQuery({ nested: [1, 2] }, doc), true, "an element may be an array");
    assert.equal(matchesQuery({ nested: 1 }, doc), false, "arrays are not flattened");
  });

  it("$in matches when any element is listed", () => {
    assert.equal(matchesQuery({ tags: { $in: ["green", "blue"] } }, doc), true);
    assert.equal(matchesQuery({ tags: { $in: ["green"] } }, doc), false);
    assert.equal(matchesQuery({ tags: { $in: [] } }, doc), false);
  });

  it("range operators match when any element satisfies them", () => {
    assert.equal(matchesQuery({ scores: { $gt: 7 } }, doc), true);
    assert.equal(matchesQuery({ scores: { $gte: 8 } }, doc), true);
    assert.equal(matchesQuery({ scores: { $lt: 4 } }, doc), true);
    assert.equal(matchesQuery({ scores: { $lte: 3 } }, doc), true);
    assert.equal(matchesQuery({ scores: { $gt: 8 } }, doc), false);
    assert.equal(matchesQuery({ scores: { $lt: 3 } }, doc), false);
  });

  it("evaluates each operator of one condition independently (a different element may satisfy each)", () => {
    // 3 < 5 and 8 > 5 hold for different elements; no single element is in (4, 6).
    assert.equal(matchesQuery({ scores: { $gt: 4, $lt: 6 } }, doc), true);
  });

  it("range operators do not compare across types", () => {
    assert.equal(matchesQuery({ tags: { $gt: 1 } }, doc), false);
    assert.equal(matchesQuery({ scores: { $gt: "a" } }, doc), false);
  });

  it("$ne and $nin are the exact negations of $eq and $in", () => {
    assert.equal(matchesQuery({ tags: { $ne: "red" } }, doc), false);
    assert.equal(matchesQuery({ tags: { $ne: "green" } }, doc), true);
    assert.equal(matchesQuery({ tags: { $nin: ["green", "blue"] } }, doc), false);
    assert.equal(matchesQuery({ tags: { $nin: ["green"] } }, doc), true);
  });

  it("$not negates the array-aware result", () => {
    assert.equal(matchesQuery({ tags: { $not: { $eq: "red" } } }, doc), false);
    assert.equal(matchesQuery({ scores: { $not: { $gt: 100 } } }, doc), true);
  });

  it("$exists, $type and $regex keep their whole-value meaning", () => {
    assert.equal(matchesQuery({ tags: { $exists: true } }, doc), true);
    assert.equal(matchesQuery({ tags: { $type: "array" } }, doc), true);
    assert.equal(matchesQuery({ tags: { $type: "string" } }, doc), false);
    assert.equal(matchesQuery({ tags: { $regex: "^red" } }, doc), false);
  });

  it("scalar fields are unaffected", () => {
    assert.equal(matchesQuery({ n: 5 }, { n: 5 }), true);
    assert.equal(matchesQuery({ n: { $gt: 4 } }, { n: 5 }), true);
    assert.equal(matchesQuery({ n: { $ne: 5 } }, { n: 5 }), false);
    assert.equal(matchesQuery({ n: { $ne: 5 } }, {}), true);
  });

  it("$pull still tests array elements with scalar semantics", () => {
    const result = updateDocument({ _id: "a", matrix: [[1, 2], [3], 1] }, { $pull: { matrix: { $eq: 1 } } });
    assert.deepEqual(result.matrix, [[1, 2], [3]]);
  });
});
