# ADR 0024: Document Bodies Are Verified on Demand by `db.verify()` or the `verify` Open Option

## Status

Accepted (V1.2).

## Context

Before [ADR 0021](0021-bounded-windowed-reads.md), `open()` decoded the body of
every `put1` record during replay, so a document whose body could not be
decoded (its record CRC valid, but the encoded document malformed, for example
after an encoder bug or a file written by another tool) made `open()` fail.
ADR 0021 (decision 3) stopped decoding documents during replay: only the live
documents of collections that have indexes are decoded, once, by the index
backfill at the end of replay. A malformed document in a collection without
indexes is now detected only when it is first read, by whatever query reaches
it.

The record CRC is still checked for every record at `open()`, so on-disk
corruption (bit flips, torn writes) is still caught there. What is no longer
checked at `open()` is the decodability of document bodies outside indexed
collections. Applications that relied on `open()` as an integrity check need a
way to get it back, at a cost they choose.

## Decision

Two entry points, sharing one routine (`PocketCollection.verifyLiveDocuments`):

### `db.verify(options?)`: a report, on demand

```ts
db.verify({ collections?: string[], maxErrors?: number }): VerifyResult
```

- Reads every **live** document of the selected collections (all by default)
  in file order through the windowed reader (ADR 0021): memory stays bounded by
  `maxReadBytes`, superseded versions are not read.
- For each document, checks that the record is a `put1`, that its CRC is valid,
  that its body decodes, and that the decoded document's `_id` and the
  record's collection id match the record's identity. Each failure becomes an
  issue `{ collection, id, offset, message }`.
- Never throws for a bad document: it returns
  `{ ok, documentCount, errorCount, errors, truncated, collections }`. `errors`
  holds at most `maxErrors` issues (default 100) so a badly damaged file does not
  produce an unbounded report; `errorCount` counts them all and `truncated` says
  whether the list was cut.
- Throws only on a misuse: an unknown collection name, or an invalid
  `maxErrors`.
- Usable at any time on an open database (diagnostics, a CLI `check` command,
  before a backup).

### `open({ verify: true })`: fail fast at open

- After replay and index backfill, decodes the live documents of every
  collection **without** indexes (those with indexes were just decoded by the
  backfill) and throws on the first invalid one. `open()` then closes the file
  and releases the lock, as for any failed open.
- Default `false`: the cost is one decode of every live document of unindexed
  collections, which is exactly what ADR 0021 removed from `open()`.

## Consequences

- Applications choose when to pay for a full decode: never, at every `open()`
  (`verify: true`, the pre-0.2.1 guarantee), or on demand (`db.verify()`).
- With `verify: true`, every live document is decoded exactly once at `open()`
  (indexed collections by the backfill, the others by the verification).
  Superseded versions are never decoded, unlike before ADR 0021.
- `verify()` reports issues it can attribute to a document. A CRC mismatch on a
  record that is not live (superseded version) is not reported by `verify()`;
  `open()` already rejects a CRC mismatch on any record that is not the last
  one, so such a file cannot be open in the first place.

## Alternatives Considered

- **Only an open option.** Simpler, but gives no way to check a database that
  is already open, and no report: the first error stops everything.
- **Only `verify()`.** Applications wanting the former fail-fast `open()` would
  need to call it after every open and translate the report into an error
  themselves.
- **Verify every collection at `open({ verify: true })`, indexed ones
  included.** Would decode indexed collections twice; the backfill already
  fails `open()` on an undecodable document.
- **A checksum of the encoded document inside the payload.** The record CRC
  already covers the payload bytes; what can go wrong past it is the encoding
  itself, which only decoding detects.
