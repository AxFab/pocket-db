# ADR 0025: Optional At-Rest Encryption, One AES-256-GCM Seal per Record Payload

## Status

Accepted (2026-12-26, PR #11). Implemented by the `encryptionKey` open option
(`src/storage/encryption.ts`, `src/storage/file-header.ts`,
`tests/encryption.test.ts`, `benchmarks/encryption.ts`). The on-disk layout
below (format major 1 header, `ENC1` extension, sealed payloads) is frozen:
any change needs a new format version or a new header extension.

## Context

Pocket DB targets desktop apps, CLI tools and Electron apps, whose database
file often lives in a synced folder, a backup, or on a laptop that can be
lost. Some of that data is personal (genealogy, notes, health, finance), so
users ask for an option to keep the file unreadable without a key.

The encryption has to fit the storage design rather than fight it:

- **Append-only writes** ([ADR 0001](0001-append-only-storage.md)): a write
  must stay one append, never a rewrite of earlier bytes.
- **Offset reads** ([ADR 0002](0002-binary-file-format.md),
  [ADR 0021](0021-bounded-windowed-reads.md)): one document is read by
  seeking to its record, and scans read bounded windows of consecutive
  records. Decrypting one document must not require decrypting its
  neighbours.
- **Replay without decoding bodies** ([ADR 0003](0003-replay-based-startup.md)):
  `open()` only needs the identity of each `put1` record.
- **Torn-tail recovery** ([ADR 0019](0019-torn-tail-recovery-on-open.md)):
  a crash mid-append must stay detectable and recoverable.
- **Compaction in place** ([ADR 0009](0009-in-place-forward-pass-compaction.md))
  moves records to lower offsets.
- **No native dependencies**: only `node:crypto`, available on every
  supported Node version (`engines: >=18`).
- **Minimal performance impact**, and **zero impact** when the option is off.
- **Existing files keep working unchanged** (format and behaviour).

## Decision

### 1. Encrypt each record payload, keep the envelope in clear

The record envelope `[identifier][length][payload][crc32]` is unchanged.
Only the payload is replaced by a sealed payload:

```text
sealed payload = [12-byte random nonce][ciphertext, same length as plaintext][16-byte GCM tag]
AAD            = [4-byte identifier][8-byte big-endian offset of the record]
```

- **AES-256-GCM** from `node:crypto` (hardware AES on every current x86 and
  ARM CPU). Authenticated encryption: a modified byte fails decryption
  instead of producing garbage.
- **Every record is sealed**, including `ncl1` (collection names), `idx1`
  (indexed field names, partial filters), `del1`, `txnb`/`txnc`.
- The **overhead is a constant 28 bytes** per record, a multiple of 4, so
  the 4-byte payload alignment holds and an in-place re-seal has exactly the
  length of the original record.
- The **CRC32 covers the sealed bytes**, so torn writes are detected without
  the key, exactly as today. An authentication failure is never treated as
  a torn tail: the CRC was valid, so the record was tampered with, and
  `open()` throws rather than truncating it.

### 2. The record offset is authenticated (AAD), not used as nonce or salt

Binding the identifier and the offset as additional authenticated data
means a sealed record cannot be relabelled (`put1` read as `del1`), moved,
swapped with another record, or re-inserted at another position: its tag
only verifies at its own offset under its own identifier. A side effect:
removing or inserting a record anywhere but at the very end shifts the
offset of every later record, so it is detected too.

This answers the question raised during design, "mix the file offset into
the salt, because record names repeat and could help break the key":

- **Repeated or known plaintext is not a weakness of AES-GCM.** AES is
  designed to resist known- and chosen-plaintext attacks: knowing that many
  records start with the same bytes does not help recover the key. And with
  a unique nonce per record, the same plaintext encrypts to unrelated
  ciphertexts every time, so repetitions are not even visible (the test
  "uses a fresh nonce for every seal" checks this).
- **The real danger of GCM is nonce reuse.** Two messages sealed with the
  same key and nonce leak the XOR of their plaintexts, and the
  authentication key: an attacker can then forge records. So the nonce must
  never repeat under one key.
- **The offset must not be the nonce** (nor derive it): offsets *are*
  reused under the same key. Torn-tail recovery truncates the file and the
  next append is written at the offset of the discarded record (whose bytes
  may already be in a backup or a sync service); compaction writes records
  at offsets that held other records. Each case would reuse a nonce with a
  different plaintext.
- **The offset in the key derivation** (one key per record) would cost a
  key derivation per record (impossible with scrypt, measurable even with
  HKDF), for no gain over AAD: authenticating the offset already gives the
  position binding.

So the nonce is **random (96 bits from the CSPRNG)**, the offset is AAD, and
the salt stays a per-file value for the key derivation.

**Nonce budget.** With random 96-bit nonces, NIST SP 800-38D limits one key
to about 2^32 seals (collision probability below 2^-32). Every write and
every record re-sealed by `compact()` counts. A 300,000-document database
compacted every day for ten years stays around 1.1 billion seals; a
write-heavy workload should rotate the key with `cloneToFile()` (below)
long before 2^32. A future version can make this automatic (see Follow-ups).

### 3. Key supplied at open; scrypt or HKDF with a salt in the header

`pocketDb(path, { encryptionKey })`:

- a **string** is a passphrase, stretched with **scrypt** (N=2^17, r=8,
  p=1: OWASP's minimum; about 0.3 s and 128 MiB once per `open()`);
- a **32-byte `Uint8Array`** is a raw key (OS keychain, KMS,
  `randomBytes(32)`), expanded with **HKDF-SHA256**: no stretching cost.

The KDF id, its parameters and a random **16-byte salt** are stored in the
`ENC1` header extension (section 4), followed by a **key check**: a GCM tag
over an empty plaintext whose AAD is the whole file header, except the
key-check nonce, tag and the `ENC1` CRC32 that depends on them. The key check
gives a clear "invalid encryption key" at `open()` instead of a failure on
the first record, and authenticates every header byte: KDF parameters, salt,
`dataStart` and any other header extension.

Argon2id would be the preferred password KDF, but `node:crypto` only has it
from Node 24.7; the KDF id byte leaves room to add it later without
breaking existing files.

### 4. An extensible header (format major 1) with critical and ancillary extensions

Rather than spending a header bit per feature, a file that needs extra
header data gets a **version 1 header**: the same 12-byte prefix with format
major `1`, a 4-byte `dataStart` (offset of the first record), then **header
extensions** up to `dataStart`. Each extension reuses the record envelope
(`[identifier][length][payload][crc32]`), so it is self-delimiting and
CRC-checked like a record.

The **case of the identifier's first letter** says what a reader that does
not know an extension must do (as PNG does for its chunks):

- **uppercase = critical**: the file cannot be read correctly without it,
  so an unknown one fails `open()` ("requires header extension …");
- **lowercase = ancillary**: safe to ignore, an unknown one is skipped.

Encryption is the critical extension **`ENC1`**. It encrypts the records
only: header extensions always stay in clear (the salt and KDF parameters
must be readable before the key is known), and on an encrypted file the key
check authenticates them. Later features can add extensions without a new
format version: compression (critical), a pointer to an index snapshot or
creator metadata (ancillary). `cloneToFile()` writes only the extensions it
knows; unknown ancillary ones are not copied.

Compatibility:

- **plain files keep the 12-byte version 0 header**, byte for byte, so every
  existing pocket-db version still opens them;
- versions that predate the extended header refuse every version 1 file
  ("Unsupported Pocket DB format version: 1"), which is exactly what an
  encrypted file needs;
- versions that know version 1 open any future file whose critical
  extensions they understand, whatever ancillary extensions it carries.

Key handling at open is strict: an encrypted file without a key fails, a
wrong key fails with "invalid encryption key", and **a key given for an
existing plain file fails** too (silently opening it unencrypted would give
a false sense of protection).

### 5. Compaction re-seals moved records; `cloneToFile()` converts

- `compact()` (in place): a moved record is decrypted and sealed again for
  its new offset with a fresh nonce (same length, so the forward-pass
  invariant of ADR 0009 holds).
- `cloneToFile(path, { encryptionKey })`: omitted keeps the source's
  encryption (same key and salt, no new key derivation); a key writes a copy
  encrypted with that key (new salt), which **encrypts a plain database or
  rotates the key**; `null` writes a plain copy (decryption). Every record is
  sealed again for its new offset. There is no in-place key change: rotation
  is "clone with the new key, then swap files".

### 6. Replay peeks `put1` identities without a full decryption

Replay only needs the first 16 bytes of a `put1` payload (collection id and
document id). A full GCM decryption per record costs a cipher setup and a
tag check (about 5 µs in Node, whatever the payload size), which made
`open()` about 4x slower than a plain open in the first prototype. Since GCM
is AES-CTR with the first block XORed with `AES_K(nonce || 0x00000002)`, the
identity is recovered with one AES block from a long-lived ECB cipher
(`RecordCipher.peekPrefix`, under 1 µs).

That peek is **not authenticated**. It is still safe for integrity:

- only `put1` records are peeked; `ncl1`, `idx1`, `dix1`, `dco1`, `del1`,
  `txnb`, `txnc` are always fully authenticated at replay, so nobody can
  forge a deletion, a collection or an index;
- a `put1` body is authenticated every time it is read (queries, index
  backfill, `verify()`), so a tampered identity can at worst point an id at
  a record whose read then fails authentication (a detected error, never
  forged data);
- indexed collections are fully authenticated at `open()` by the index
  backfill; `open({ verify: true })` or `db.verify()` authenticate everything.

`stats()` and `compact()` liveness use the same peek; a record that
`compact()` moves is read and authenticated in full before it is re-sealed.

### 7. What stays in clear (metadata leak)

| In clear | Encrypted |
|----------|-----------|
| File header: format version, serialization format (`j`/`b`/`a`), KDF id and cost, salt | Document bodies |
| Record identifiers: the **type** of each operation (`put1`, `del1`, `idx1`, `ncl1`, `txnb`…) | Document ids (and so their creation timestamps) |
| Payload **lengths**: each document's encoded size (exact, 4-byte aligned) | Collection names and ids |
| Record count, order and file size; `txnb`/`txnc` show batch boundaries | Index field names, types, `unique`, partial filters |
| Growth over time, to someone who sees several copies of the file | Which document a `put1`/`del1` refers to |

An attacker with the file learns roughly *how many* documents of *what
sizes* were written, deleted or batched, and when growth happened if they
see several versions, but not their content, ids or which collection they
belong to. Padding payloads to size buckets would blur the sizes at a space
cost; it is left as an option for later. Encrypting the identifiers too
would need a sealed per-record header and would lose torn-tail detection
without the key; it is not worth it.

### 8. Threat model

Protects: the confidentiality and integrity of a database file at rest
(stolen disk, backup, cloud sync, shared folder) against someone without the
key.

Does not protect against:

- someone with the key or with access to the running process (the derived
  key and the hot-document cache are in memory in clear);
- **rollback**: replacing the file with an older copy, or truncating whole
  records from the end (indistinguishable from a torn tail without a
  persisted counter or MAC chain);
- traffic analysis from the metadata listed above.

Losing the key loses the data: there is no recovery mechanism, by design.

## Performance

`npm run bench:encryption --workspace benchmarks`, 50,000 documents of about
250 bytes, an indexed collection, raw key, Node 22, Linux container (4 vCPU),
median of 7 runs, averaged over two passes (the container is noisy: expect
±10–15% between passes):

| Case | Plain | Encrypted | Overhead |
|------|------:|----------:|---------:|
| `insertOne` x10,000 | 44 ms | 104 ms | +138% (~6 µs/write) |
| `insertMany` (50,000) | 230 ms | 545 ms | +137% (~6 µs/doc) |
| `open()` (replay + index backfill) | 273 ms | 517 ms | +89% |
| `findOne` by `_id` x5,000 | 30 ms | 51 ms | +71% (~4 µs/read) |
| Indexed range (~1,700 docs) | 4.8 ms | 8.8 ms | +83% |
| Full scan `find({}).toArray()` | 124 ms | 325 ms | +160% |
| `compact()` (1/3 updated) | 451 ms | 1,376 ms | +205% |
| `cloneToFile()` | 201 ms | 634 ms | +215% |
| File size | 14.3 MiB | 15.6 MiB | +9% (28 B/record + 68 B of header) |
| `open()` with a passphrase | | +300 ms | scrypt, once per open |

**Copies removed from the read and write paths.** Sealed payloads are now
decrypted straight from the read window (or from the single-record buffer)
instead of being copied out first, single-record reads return a view of their
own buffer on plain files too, and `encodeOperationRecord` builds a record in
one buffer instead of two. Measured against the first prototype on the same
machine (median of 7, two to three passes each), in absolute time:

| Case | Before (plain / encrypted) | After (plain / encrypted) |
|------|---------------------------:|--------------------------:|
| `insertOne` x10,000 | 77 / 155 ms | 44 / 104 ms |
| `insertMany` (50,000) | 321 / 679 ms | 230 / 545 ms |
| Indexed range | 5.1 / 13.9 ms | 4.8 / 8.8 ms |
| `cloneToFile()` | 311 / 929 ms | 201 / 634 ms |
| `open()`, `findOne`, full scan, `compact()` | | unchanged within noise |

Writes and clones gain 20–40% on **both** plain and encrypted files (the
double copy in `encodeOperationRecord` was there before encryption), so the
*relative* write overhead of encryption looks higher than in the first
prototype although every encrypted case is as fast or faster in absolute
terms. Reads are dominated by the per-record cipher setup, so removing one
memcpy per record barely shows on small documents; it matters more for large
ones and for GC pressure.

The cost is almost entirely a fixed **4–7 µs per record** for creating a
`node:crypto` GCM cipher object, not the AES throughput (12 MiB of AES-GCM
is a few milliseconds): Node cannot reuse a GCM context across messages.
In relative terms it roughly doubles small-document writes and point reads;
in absolute terms it stays in microseconds per operation, which is
negligible next to an `fsync` in `durability: "strict"` mode. With the option
off there is no change: plain files take the same code paths with one
`null` check.

The same comparison runs in the cross-engine suite as the
`pocket-db (relaxed-json-enc)` adapter.

## Consequences

- One option, `encryptionKey`, and no change for anyone who does not use it.
  Encrypted and plain files share every code path above the storage layer:
  `FileStorage` seals on append and opens on read, so collections, cursors,
  indexes and the cache only ever see plaintext payloads.
- Every multi-record read (replay, windowed reads) decrypts record by
  record, so bounded memory (ADR 0017, 0021) is preserved.
- Compaction and clones re-encrypt, which makes them slower (about 3–4x)
  but gives key rotation and encryption/decryption of existing databases for
  free.
- An authentication failure surfaces as an error on the read that hit it
  (or at `open()` for non-document records and indexed collections), like
  a CRC mismatch on a plain file; `verify()` reports it per document.
- The file format gains an extensible version 1 header (`dataStart` +
  critical/ancillary extensions; 80 bytes for an encrypted file). Plain files
  are unchanged, old versions refuse encrypted files cleanly, and later
  features can add header data without a new format version.

## Alternatives Considered

- **Whole-file encryption** (encrypt the file as one stream): rejected.
  Every append would need re-encryption or a stream cipher position, random
  reads would need decryption from the start or a block mode without
  authentication, and torn-tail recovery would be impossible without the
  key.
- **Page-level encryption (SQLCipher-style)**: rejected. Fixed-size pages
  fit B-tree databases; here, records of arbitrary size are appended and read
  by offset, so a record would span pages, an append would rewrite the last
  page (breaking append-only), and windowed reads would decrypt whole pages
  of unrelated records.
- **Nonce derived from the offset**: rejected, offsets are reused under the
  same key (section 2).
- **Per-record key derived from the offset or the salt**: rejected, a key
  derivation per record for no security gain over AAD.
- **Leave `put1` identities in clear for a faster replay**: rejected in
  favour of the peek (section 6), which costs about the same without leaking
  document ids (and their embedded creation timestamps).
- **A flag bit in the format major byte** (`0x80 | major`, the first
  prototype): rejected for the extensible header of section 4. A bit per
  feature runs out quickly, carries no parameters, and cannot say whether an
  older reader may safely ignore the feature.
- **ChaCha20-Poly1305**: equivalent security and also in `node:crypto`,
  faster only on CPUs without AES instructions (rare among Pocket DB's
  targets). The cipher id byte leaves room to add it.
- **A paid or native extension** (SQLite's SEE, SQLCipher): out of scope for
  a dependency-free library; `node:crypto` provides the primitives.

## Follow-ups (not implemented)

- Automatic nonce budget: count seals in the header and re-key (new salt) at
  `compact()`/clone time past a threshold.
- Optional payload padding to size buckets, to blur document sizes.
- Argon2id KDF where `crypto.argon2Sync` exists.
- `compact({ encryptionKey })` for in-place rotation (needs the whole file
  re-sealed, as with a clone, so the gain over `cloneToFile()` is small).
