# ADR 0026: An Uncommitted Batch Is Removed from the Log, Not Only Ignored on Replay

## Status

Accepted.

## Context

[ADR 0005](0005-transaction-envelope.md) wraps `insertMany`, `updateMany` and
`deleteMany` in a `txnb`/`txnc` envelope. When the log ends with an open `txnb`
(a crash mid-batch), replay discarded the staged records, with "no repair step".

That was wrong: the `txnb` stayed in the file, and the next session appended its
records after it. On the following open:

- those records were staged with the abandoned batch and silently discarded;
- if they included another batch, its `txnb` was seen as nested and `open()`
  threw `Invalid transaction operation: nested transaction begin.`

Torn-tail recovery ([ADR 0019](0019-torn-tail-recovery-on-open.md)) did not help:
it only removes the last, incomplete record of the batch.

A crash was not even required. A batch method that threw while writing (disk
full, a document the encoder rejects) left the same open `txnb`, and every later
write of that session was lost on reopen.

## Decision

**Never leave an open `txnb` in the log.**

- *On open*: if the log ends with an uncommitted batch, truncate the file back to
  its `txnb`. This is reported like a torn tail (`Database.recovered`, warning).
- *On a write error*: `FileStorage.appendTransaction()` is the only writer of
  `txnb`/`txnc`. If anything throws before the commit, it truncates the file back
  to the `txnb` and rethrows.
- With `durability: "strict"`, both truncations are followed by an fsync.

**Recover files already affected.** They hold later writes after an abandoned
batch. A batch only contains records of one kind (`put1` or `del1`), for one
collection, with at most one record per document. So the first record that breaks
one of these rules, or a new `txnb`, was certainly written after the batch.

- Records from that point on are applied; the ones before it are skipped.
- The file is not truncated. The same limit is found on every open, and a warning
  is logged until `compact()` removes the skipped records.
- If nothing breaks the rules, the end of the file is treated as a plain
  crashed batch and truncated.

Affected files may have been written by several sessions that did not see each
other's writes. To keep such a file openable:

- a record for a collection that no longer exists, or the drop of an index that no
  longer exists, is ignored;
- when documents share a value of a `unique` index, the most recently written one
  is kept and the others are deleted, with a warning that lists their ids.

These two rules only apply when an abandoned batch is followed by other records.
Elsewhere, both cases still fail `open()`.

## Consequences

- A crash mid-batch costs that batch and nothing else.
- No format change. Files stay readable by earlier versions.
- In an already affected file, later writes that look like the batch are lost
  (for example `insertOne` into the same collection right after a crashed
  `insertMany`). They were already invisible, but the truncation also removes
  them from the file. The changelog advises keeping a copy.
- If several sessions each created a collection with the same name after the
  abandoned batch, only the last one is reachable by name.
- Committed batches are replayed exactly as before; the checks above only run
  on a batch without `txnc`.

## Alternatives Considered

- **Append an "abort" record instead of truncating**: a new operation that earlier
  versions reject, for no benefit over the truncation already used by ADR 0019.
- **Apply every record of an uncommitted batch**: would recover all later writes in
  affected files, but break batch atomicity after an ordinary crash.
- **Encode all documents before writing the `txnb`**: avoids encoder errors only,
  not I/O errors, and holds the whole encoded batch in memory.
