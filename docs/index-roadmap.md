# Index Roadmap — Ideas Under Consideration

Working notes from a design discussion covering everything considered as a
follow-up to secondary indexing beyond V1 (see [ADR 0006](adr/0006-secondary-indexing-strategy.md)
and [indexes.md](indexes.md)). Each entry: what it is, verdict, and why.
Ordered as a suggested release sequence, grouped in tiers rather than a
strict list — items within a tier are independent of each other.

## Tier 1 — Near-term, low-risk, additive to the existing index types

These extend `QueryIndex`'s existing `add`/`remove`/`update`/`scan` contract
without new data structures or planner surgery.

### 1. Multikey (array field) indexing
**Implemented** — see [ADR 0020](adr/0020-multikey-and-partial-indexes.md) and
[indexes.md](indexes.md#multikey-indexes). Automatic (no option), backed by
MongoDB-style array semantics in the query evaluator. Original assessment:
**Good idea.** Today `StringIndex`/`NumberIndex` silently skip array-valued
fields entirely. MongoDB's multikey approach — index every array element as
a separate entry pointing back to the same document — is a well-understood,
additive extension: no new structure, just each existing index type
learning to fan out over array elements on `add()`/`remove()`. Fills a real,
common gap (e.g. "tags contains X").

### 2. Partial indexes
**Implemented** — see [ADR 0020](adr/0020-multikey-and-partial-indexes.md) and
[indexes.md](indexes.md#partial-indexes). `partialFilterExpression`, persisted as
JSON in `idx1`; the planner uses structural implication only (no semantic
reasoning such as `$eq` ⇒ `$in`). Original assessment: **Good idea.** Index only documents matching a filter expression (e.g.
exclude `status: "archived"`). More general and more useful than the
sparse-by-default behavior we already have for free (missing/non-conforming
values are already silently skipped — no work needed there, it's already
equivalent to MongoDB's `sparse` property). Layers onto existing index
types as an inclusion filter, not a new structure.

## Tier 2 — Medium complexity, high value, reuses solved patterns

### 3. Compound index (concatenated multi-field sorted key)
**Good idea — already ADR 0006's own stated V3 target.** One sorted
structure keyed on the concatenation of several fields in a declared order.
Serves queries that supply an equality prefix (optionally + one trailing
range) far better than one field alone, and returns results pre-sorted when
the query's `sort()` matches the index's field order — a real advantage
nothing else here offers. Real cost: `QueryIndex.scan()` currently takes one
`FieldPredicate`; a compound index needs the planner to hand it several
predicates at once and decide how much of a usable prefix the query
supplies — genuine planner surgery, not additive registration. Field order
becomes an API design decision the caller must get right. Also unlocks
compound `unique` constraints (e.g. unique `(tenantId, email)`), a
commonly-wanted feature on its own. Does **not** help two independent range
predicates in the same query (e.g. date range + duration range) — only one
range field per compound index narrows.

### 4. Projection / covering-fields cache ("compound index" as originally proposed)
**Good idea, complementary to #3, not a substitute for it.** Keep an
in-memory, unsorted copy of a predefined set of fields per document (id →
values), used to evaluate the *residual* query — the part left over after
the planner's chosen index narrows the candidate set — without reading and
decoding the document from disk. Doesn't narrow candidates the way an index
does; it cheapens the per-candidate filter step that currently costs a full
disk read + JSON decode. Works for any predicate shape on covered fields
(not just equality-prefix), which is what a compound index doesn't cover.

Needs two things done deliberately, both already solved elsewhere in the
codebase:
- **Offset-versioned, not "always current."** Cursors snapshot `{id,
  offset}` at `find()` time ([ADR 0004](adr/0004-cursor-snapshot-semantics.md))
  and iterate that frozen set; consulting a mutable, always-latest
  projection during iteration would leak a concurrent write's new values
  into an old cursor's evaluation. Reuse the document cache's own fix
  ([ADR 0008](adr/0008-optional-document-cache.md)): key by id, tag each
  entry with its offset, treat a mismatch as a miss and fall back to disk.
- **Opt-in and bounded**, like the document cache — a projection over the
  whole collection is unconditional memory cost, unlike a selective
  single-field index, and ADR 0008 already treats "always-on" as an
  unwelcome default for this project's memory-constrained targets.

Two ways to scope the first cut: expose the reverse `valuesById` map that
`NumberIndex`/`StringIndex` already maintain internally (near-free, but only
covers already-indexed fields), or build a standalone small columnar cache
for arbitrary predefined fields (more general — any type, any operator,
including `$ne`/`$exists` which the typed indexes can't answer at all — more
building).

## Tier 3 — Narrow, specialized, build only if a concrete need shows up

### 5. Spatial / KD-tree-style index
**Bad idea as a general "compound field" index; good idea as its own
narrowly-scoped feature if a real spatial or multi-independent-range use
case appears.** A KD-tree only pays for itself at low dimensionality (2-4
fields) and for query shapes it's actually built for — arbitrary
multi-dimensional range windows and nearest-neighbor, not the
equality/single-range/sort shape most business queries have (where a
compound index wins, sort included for free, and a plain hash-map index
beats it on pure equality). It does genuinely solve the case a compound
index can't: two *independent* range predicates plus an order-by (e.g. the
flight-search shape — departure window + stay-duration window, sorted by
price). Real costs if pursued: rebalancing/deletion is awkward (no local
rotation like a BST; real systems tombstone-and-rebuild rather than delete
structurally — a natural fit would be piggybacking a rebuild onto the
existing `refreshIndexesAfterCompaction()` hook), missing-field semantics
need an explicit rule (exclude documents lacking any declared dimension),
and the planner integration is at least as much surgery as the compound
index. Keep scoped as its own `SpatialIndex` type, not folded into general
multi-field indexing.

### 6. TTL indexes
**Plausible, not deeply vetted.** Auto-expire documents once a date field
passes a threshold, via a background reaper — orthogonal to query planning.
Could suit embedded use cases like caches/sessions. Worth a proper look on
its own rather than bundling into the indexing work above.

## Considered and not recommended

- **Wildcard indexes** (index arbitrary/unknown field names) — structurally
  at odds with pocket-db's explicit `createIndex(field, ...)` model.
- **Hashed indexes** (sharding distribution) — no sharding concept in a
  single-process embedded db; not applicable.
- **Clustered collections** (documents physically stored in key order,
  replacing the separate primary index) — conflicts with the append-only
  storage model ([ADR 0001](adr/0001-append-only-storage.md)); a much
  bigger architectural question than an index type, out of scope here.
- **Text index / full-text search** — a categorically different product
  (tokenization, stemming, relevance scoring — see MongoDB's own trajectory
  of eventually needing to bolt on real Lucene via Atlas Search rather than
  deepen its homegrown `$text` index). Would also directly worsen the
  already-documented slow-`open()`-from-full-replay tradeoff, and strains
  the "indexes narrow, documents always filter" invariant. Recommend
  pointing users at composing pocket-db with a small embeddable JS search
  library (lunr.js, MiniSearch, FlexSearch) instead of building this in.
- **Vector search** — noted in passing as a possible future angle (embedded
  ANN over embeddings), not seriously evaluated here.
