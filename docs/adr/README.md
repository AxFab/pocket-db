# Architecture Decision Records

Records of significant architectural decisions in Pocket DB, why they were
made, and what they trade off against.

| ADR | Title | Status |
|-----|-------|--------|
| [0001](0001-append-only-storage.md) | Append-Only Storage, No In-Place Updates | Accepted |
| [0002](0002-binary-file-format.md) | Self-Describing Binary Record Format | Accepted |
| [0003](0003-replay-based-startup.md) | Rebuild All In-Memory State by Replaying the Log at Open | Accepted |
| [0004](0004-cursor-snapshot-semantics.md) | Cursors Snapshot Their Candidate Set at Creation | Accepted |
| [0005](0005-transaction-envelope.md) | Batch Atomicity via `txnb`/`txnc` Envelope Records | Accepted |
| [0006](0006-secondary-indexing-strategy.md) | In-Memory, Type-Specific Secondary Indexes | Accepted |
| [0007](0007-unique-constraint-check-before-append.md) | Unique Constraints Checked Before the Append | Accepted |
| [0008](0008-optional-document-cache.md) | Hot-Document Cache Is Opt-In and Zero-Cost When Disabled | Accepted |
| [0009](0009-in-place-forward-pass-compaction.md) | Compaction Rewrites the File In-Place, in a Single Forward Pass | Accepted |
| [0010](0010-single-process-file-lock.md) | Single-Writer Enforcement via a PID Lock File | Accepted |
| [0011](0011-esm-first-dual-build.md) | ESM-First Source with a Generated CommonJS Build | Accepted |
| [0012](0012-synchronous-writes.md) | All Storage I/O Is Synchronous, No Write Queue | Accepted |
| [0013](0013-mongodb-style-object-id.md) | 12-Byte ObjectId-Style Document Identifiers | Accepted |
| [0014](0014-clone-to-new-file.md) | Clone Writes the Live Data Set to a New File, Separate from `compact()` | Partially accepted (`cloneToFile()` implemented; `compact({ backup })` proposed) |
| [0015](0015-lockfree-readonly-sessions.md) | Lock-Free Readonly Sessions via a Sidecar Generation Counter and Per-Record Identity Checks | Proposed (single-read `readOperationAtOffset` implemented) |
| [0016](0016-bounded-candidate-range-read.md) | Multi-Candidate Reads Are Bounded to the Candidate Range, Not the Whole File | Superseded by [0021](0021-bounded-windowed-reads.md) |
| [0017](0017-streaming-replay-buffer.md) | Replay Reads the Log Through a Bounded Sliding Window, Not One Whole-File Buffer | Accepted |
| [0018](0018-lazy-bulk-read-by-limit.md) | The Bulk-Range Read Is Deferred Until `limit` Is Known, With a Bounded Per-Record Fallback | Superseded by [0021](0021-bounded-windowed-reads.md) |
| [0019](0019-torn-tail-recovery-on-open.md) | Torn-Tail Recovery on Open, Scoped Strictly to the Trailing Record | Accepted |
| [0020](0020-multikey-and-partial-indexes.md) | Multikey Indexing Is Automatic and Backed by Array Query Semantics; Partial Indexes Persist a JSON Filter and Are Planned by Structural Implication | Accepted |
| [0021](0021-bounded-windowed-reads.md) | Every Multi-Record Read Goes Through Bounded, Growing Windows in File Order; Index Backfill Is Deferred to One Pass at the End of Replay | Accepted |
| [0022](0022-id-ordered-view-and-id-pagination.md) | `_id` Ranges and `sort({ _id })` Are Served by a Lazily Built, Copy-on-Write Sorted View of the Primary Index | Accepted |
| [0023](0023-index-provided-sort-order.md) | Serve `sort()` on a Number-Indexed Field from the Index Order | Proposed |
| [0024](0024-document-verification.md) | Document Bodies Are Verified on Demand by `db.verify()` or the `verify` Open Option | Accepted |
| [0025](0025-per-record-encryption-at-rest.md) | Optional At-Rest Encryption, One AES-256-GCM Seal per Record Payload | Accepted |
| [0026](0026-uncommitted-batch-recovery.md) | An Uncommitted Batch Is Removed from the Log, Not Only Ignored on Replay | Accepted |
| [0027](0027-dot-notation.md) | Dot Notation Resolves a Path at Evaluation Time; a Literal Dotted Key Wins | Accepted |

See also the spec-level docs these ADRs reference: [storage.md](../storage.md),
[file-format.md](../file-format.md), [indexes.md](../indexes.md),
[compact.md](../compact.md), [cache.md](../cache.md), [query.md](../query.md).
