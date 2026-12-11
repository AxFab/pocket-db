# File Format

Pocket DB files are append-only operation logs.

All multi-byte integers in the current format are encoded as big-endian unless
explicitly stated otherwise.

## File Header

Every database file starts with a 12-byte file header:

```text
8 bytes   magic string "pocketdb" (ASCII)
1 byte    file format major version
1 byte    file format minor version
1 byte    serialization format ('j' = JSON, ASCII)
1 byte    serialization format version
```

The magic string is used to reject files that are not Pocket DB files. The
format major version gates breaking changes; any mismatch causes `open()` to
throw. The serialization format byte identifies the document encoding used
throughout the file; all operation payloads that embed documents use the same
format. Mixing serialization formats inside one file is not supported.

Current values:

| Field | Value |
|-------|-------|
| magic | `pocketdb` |
| format major | `0` |
| format minor | `1` |
| serialization format | `j` (0x6a) JSON — default, or `b` (0x62) BSON, or `a` (0x61) AMF3 |
| serialization version | `0` |

The format is chosen via the `serialization` option on `pocketDb()` when a
**new** file is created; it is read from the header (not re-selectable) when
opening an existing file. Whichever format is recorded, every `put1` payload
in the file is a document encoded in that format — see the encoders under
`src/storage/encoding/` for the BSON/AMF3 wire layouts, which are not detailed
byte-by-byte in this document (only the JSON case is below in "Put Document").

Operation records start at byte offset 12 (immediately after the file header),
or at byte offset 64 on an encrypted file (see below).

## Encrypted Files

An encrypted file (`encryptionKey` open option,
[ADR 0025](adr/0025-per-record-encryption-at-rest.md)) sets the high bit of the
format major byte (`0x80 | major`, so `0x80` today; versions without
encryption support refuse it as an unknown major version) and is followed by a
52-byte encryption header:

```text
1 byte    cipher id (1 = AES-256-GCM)
1 byte    KDF id (1 = scrypt over a passphrase, 2 = HKDF-SHA256 over a raw 32-byte key)
1 byte    scrypt log2(N)   (0 for HKDF)
1 byte    scrypt r         (0 for HKDF)
1 byte    scrypt p         (0 for HKDF)
3 bytes   reserved, zero
16 bytes  salt
12 bytes  key-check nonce
16 bytes  key-check tag (AES-GCM of an empty plaintext, AAD = 12-byte file header + the 24 bytes above)
```

Every record keeps the envelope below (identifier, length and CRC32 in clear,
the CRC32 computed over the stored bytes), but its payload is sealed:

```text
12 bytes  random nonce
N bytes   AES-256-GCM ciphertext of the plaintext payload (same length, so still 4-byte aligned)
16 bytes  GCM tag, AAD = identifier (4 bytes) + record offset (uint64 big-endian)
```

Every operation (including `ncl1`, `idx1`, `del1`, `txnb`/`txnc`) is sealed,
so an encrypted record is always 28 bytes longer than its plain equivalent.
The payload layouts documented below describe the **plaintext**.

## Operation Record

Every operation record has the same outer layout:

```text
4 bytes   operation identifier (4 ASCII bytes)
4 bytes   payload length, uint32 big-endian
N bytes   payload (padded to 4-byte alignment, length stored is padded length)
4 bytes   crc32(identifier + length_field + payload)
```

The operation identifier also acts as a per-operation magic value. The CRC32
is computed over the identifier, the length field, and the full padded payload.
A checksum mismatch causes the read to throw immediately.

Total record size: `4 + 4 + N + 4` bytes, where N is the padded payload length.

## U29

`U29` encodes an unsigned 29-bit integer in 1 to 4 bytes, using the same broad
shape as UTF-8 variable-length encoding. The high bit of each byte signals
whether more bytes follow.

| Range | Bytes used |
|-------|-----------|
| 0x00 – 0x7F | 1 |
| 0x80 – 0x3FFF | 2 |
| 0x4000 – 0x1FFFFF | 3 |
| 0x200000 – 0x1FFFFFFF | 4 |

Pocket DB uses `U29` for UTF-8 string and JSON byte lengths inside payloads.

## Operations

### `ncl1` — New Collection

```text
4 bytes   collection id
U29       collection name byte length
N bytes   collection name, UTF-8
padding   zero bytes until payload is aligned to 4 bytes
```

The collection id is a 4-byte binary identifier chosen randomly at creation
time. Collection names must be unique inside a database. A `ncl1` record is
written whenever `db.collection(name)` is called for a name not yet in the
database.

### `dco1` — Drop Collection

```text
4 bytes   collection id
```

Marks the collection and all its documents as deleted. During replay, `dco1`
removes the collection from the in-memory registry and clears its primary index.
Compaction discards all `ncl1`, `idx1`, and `put1` records that belonged to
the dropped collection.

### `idx1` — Create Index

```text
4 bytes   collection id
1 byte    index type (1 = string, 2 = number)
1 byte    unique flag (0 = false, 1 = true)
U29       field name byte length
N bytes   field name, UTF-8
[ optional partial filter section, present only for partial indexes:
  1 byte    marker (0x01)
  U29       filter byte length
  N bytes   filter expression, JSON (UTF-8) ]
padding   zero bytes until payload is aligned to 4 bytes
```

Index definitions are persisted in the log. Index contents are rebuilt in
memory when the database opens. A `idx1` record is written once per
`createIndex()` call; calling `createIndex()` again for the same field, type,
and `unique` flag is a no-op at the log level.

The `unique` flag marks the index as a uniqueness constraint: every write is
checked against it (see [indexes.md](indexes.md#unique-indexes)) before its
`put1` record is appended. This is a V1.1 addition to the `idx1` payload —
files written before it lack the byte entirely, so the format is not backward
compatible with pre-unique-index database files.

The optional **partial filter section** holds a `partialFilterExpression` (see
[indexes.md](indexes.md#partial-indexes)). Padding is always zero, so a
non-zero byte right after the field name unambiguously starts the section. An
ordinary (non-partial) index is written with no section at all — byte for byte
what earlier versions wrote — so a database that never uses partial indexes
stays readable by older versions. A database containing a partial index is not
readable by versions that predate them (they reject the record as an
unrecognised layout). Multikey indexing needs no format change: it is a
property of how index contents are built from documents, not of the definition.

### `dix1` — Drop Index

```text
4 bytes   collection id
U29       field name byte length
N bytes   field name, UTF-8
padding   zero bytes until payload is aligned to 4 bytes
```

During replay, `dix1` removes the named index from the in-memory index manager
of its collection.

### `put1` — Put Document

```text
4 bytes    collection id
12 bytes   document id
U29        JSON document byte length
N bytes    JSON.stringify(document), UTF-8
padding    zero bytes until payload is aligned to 4 bytes
```

`put1` is used for inserts, replacements, and updates. The document is stored as
its full JSON representation. Replay updates the primary index to point to the
latest `put1` offset for each document id; earlier versions of the same document
are superseded and become dead records until the next compaction.

### `del1` — Delete Document

```text
4 bytes    collection id
12 bytes   document id
```

Replay removes the document id from the collection's primary index and all
secondary indexes. There is no padding: the payload is exactly 16 bytes and is
already 4-byte aligned.

### `txnb` — Transaction Begin

```text
empty payload
```

Starts a transaction group. Operations after `txnb` are staged during replay
until a matching `txnc` is found. Nested `txnb` inside an open transaction is
an error.

### `txnc` — Transaction Commit

```text
empty payload
```

Commits the staged transaction operations all at once. If the log ends after
`txnb` without a `txnc` (e.g. the process crashed mid-batch), the staged
operations are silently discarded during replay. `txnc` without a preceding
`txnb` is an error.

### `hol0` — Hole

```text
empty payload (or arbitrary payload)
```

A no-op placeholder. Replay skips `hol0` records entirely. Compaction discards
them. Reserved for future use: potential uses include reserving space for
in-place rewriting within a single record slot, or acting as a tombstone in
scenarios where an operation is logically cancelled before the file is
compacted.

## Document Identifiers

Document ids are 12-byte ObjectId-style values:

```text
4 bytes   unix timestamp, seconds, big-endian
5 bytes   process-random (fixed per process lifetime)
3 bytes   monotonic counter, big-endian, wraps at 0xFFFFFF
```

Exposed as 24-character lowercase hexadecimal strings.

The process-random component differentiates ids generated by different
processes; the counter differentiates ids generated within the same second by
the same process. The combination makes collisions extremely unlikely without
requiring global coordination.

## Payload Alignment

All payloads with variable-length content are zero-padded to 4-byte alignment.
The stored payload length includes the padding. Decoders verify that padding
bytes are zero and reject payloads with non-zero padding.

## Summary Table

| Identifier | Name | Payload size |
|-----------|------|-------------|
| `ncl1` | New collection | variable (aligned) |
| `dco1` | Drop collection | 4 bytes |
| `idx1` | Create index | variable (aligned) |
| `dix1` | Drop index | variable (aligned) |
| `put1` | Put document | variable (aligned) |
| `del1` | Delete document | 16 bytes |
| `txnb` | Transaction begin | 0 bytes |
| `txnc` | Transaction commit | 0 bytes |
| `hol0` | Hole | 0 bytes |
