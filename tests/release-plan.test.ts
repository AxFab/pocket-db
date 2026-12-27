import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decideRelease, hasChangelogEntry, minorOf, type ReleaseFacts } from "../scripts/release-plan.js";

// Tests for the decisions of `npm run release:all`.

describe("minorOf", () => {
  it("reads the major and minor of a version or a range", () => {
    for (const version of ["0.4.0", "0.4.12", "^0.4.1", "~0.4.0"]) {
      assert.equal(minorOf(version), "0.4", version);
    }
    assert.notEqual(minorOf("0.40.0"), minorOf("0.4.0"));
  });

  it("refuses what is not a version", () => {
    for (const version of ["latest", "*", "file:../pocket-db", "0.4"]) {
      assert.throws(() => minorOf(version), /Not a version/, version);
    }
  });
});

describe("hasChangelogEntry", () => {
  it("only accepts a section of this exact version", () => {
    const changelog = "# Changelog\n\n## [Unreleased]\n\nNotes for 0.4.0\n\n## [0.3.1] — 2026-12-26\n";
    assert.equal(hasChangelogEntry(changelog, "0.3.1"), true);
    assert.equal(hasChangelogEntry(changelog, "0.4.0"), false);
    assert.equal(hasChangelogEntry(changelog, "0.3.10"), false);
  });
});

describe("decideRelease", () => {
  const base: ReleaseFacts = { version: "0.4.0", head: "aaaaaaaaaa", onNpm: false, changedSinceTag: false };
  const head = base.head;
  const other = "bbbbbbbbbb";

  const cases: Array<[string, Partial<ReleaseFacts>, string[] | RegExp]> = [
    ["a new version on npm", {}, ["tag", "publish", "push-tag"]],
    ["a new version of a project that is not on npm", { onNpm: undefined }, ["tag", "push-tag"]],
    ["a version tagged beforehand", { localTag: head, remoteTag: head }, ["publish"]],
    ["a release stopped before the push of the tag", { localTag: head, onNpm: true }, ["push-tag"]],
    ["the same, after a commit that ships nothing", { localTag: other, onNpm: true }, ["push-tag"]],
    ["a released version", { localTag: head, remoteTag: head, onNpm: true }, []],
    ["a released version whose tag was not fetched", { remoteTag: head, onNpm: true }, []],
    ["a released version, after a commit that ships nothing", { localTag: other, remoteTag: other, onNpm: true }, []],
    ["a released version, after a change of the code",
      { localTag: other, remoteTag: other, onNpm: true, changedSinceTag: true }, /the code changed since v0\.4\.0/],
    ["the same for a project that is not on npm",
      { localTag: other, remoteTag: other, onNpm: undefined, changedSinceTag: true }, /the code changed/],
    ["a version published without a tag", { onNpm: true }, /on npm but tag v0\.4\.0 does not exist/],
    ["a tag left on another commit", { localTag: other }, /tag v0\.4\.0 is on another commit \(bbbbbbb\)/],
    ["the same for a project that is not on npm", { localTag: other, onNpm: undefined }, /on another commit/],
    ["two different tags", { localTag: head, remoteTag: other }, /not on the same commit/]
  ];

  for (const [name, facts, expected] of cases) {
    it(name, () => {
      const decision = decideRelease({ ...base, ...facts });

      if (expected instanceof RegExp) {
        assert.ok("blocked" in decision, JSON.stringify(decision));
        assert.match(decision.blocked, expected);
      } else {
        assert.deepEqual(decision, { steps: expected });
      }
    });
  }
});
