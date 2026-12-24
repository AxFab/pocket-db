import {
  type Cipher,
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  randomFillSync,
  scryptSync,
  timingSafeEqual
} from "node:crypto";

/**
 * At-rest encryption of operation payloads (ADR 0025).
 *
 * Every record keeps its clear envelope (`[identifier][length][payload][crc32]`)
 * so replay can still delimit records, detect torn tails and skip unknown
 * data without the key. Only the payload is encrypted, with AES-256-GCM:
 *
 * ```
 * sealed payload = [12-byte random nonce][ciphertext (same length as plaintext)][16-byte tag]
 * AAD            = [4-byte identifier][8-byte big-endian record offset]
 * ```
 *
 * Binding the identifier and the offset as additional authenticated data
 * means a record cannot be relabelled (`put1` → `del1`), moved, swapped with
 * another record or replayed at another position without failing
 * authentication. The CRC32 of the envelope is computed over the *sealed*
 * payload, so torn-write detection works exactly as for plain files.
 *
 * The data key is derived once per open from the caller's key material and a
 * random 16-byte salt stored in the file's `ENC1` header extension (see
 * {@link ENCRYPTION_EXTENSION_BYTES}): scrypt for passphrases (strings),
 * HKDF-SHA256 for raw 32-byte keys. `ENC1` encrypts the records only: the
 * header itself (including the extension) stays in clear, so the salt and
 * KDF parameters can be read before the key is known, but every header byte
 * is authenticated by the key check.
 */

/** Size of the random nonce prefixed to every sealed payload (GCM standard 96 bits). */
export const ENCRYPTION_NONCE_BYTES = 12;
/** Size of the GCM authentication tag appended to every sealed payload. */
export const ENCRYPTION_TAG_BYTES = 16;
/**
 * Bytes a sealed payload adds to its plaintext (nonce + tag). A multiple of 4,
 * so the 4-byte payload alignment of the record format is preserved.
 */
export const ENCRYPTION_OVERHEAD_BYTES = ENCRYPTION_NONCE_BYTES + ENCRYPTION_TAG_BYTES;

/** Size of the random salt used by the key derivation. */
export const ENCRYPTION_SALT_BYTES = 16;
/** Size of the derived AES-256 data key. */
export const ENCRYPTION_KEY_BYTES = 32;

/**
 * Identifier of the header extension that marks an encrypted file and holds
 * its key derivation parameters. Uppercase first letter: **critical** — a
 * reader that does not know it must refuse the file rather than read sealed
 * payloads as documents.
 */
export const ENCRYPTION_EXTENSION_ID = "ENC1";

/** Cipher identifier stored in the encryption header: AES-256-GCM. */
export const CIPHER_AES_256_GCM = 1;
/** KDF identifier: scrypt over a passphrase (string key). */
export const KDF_SCRYPT = 1;
/** KDF identifier: HKDF-SHA256 over a raw 32-byte key (`Uint8Array` key). */
export const KDF_HKDF_SHA256 = 2;

/**
 * Default scrypt cost: N = 2^17, r = 8, p = 1 (OWASP's recommended minimum
 * for scrypt). About 128 MiB of memory and 0.1–0.5 s once per `open()`.
 * Stored in the header, so it can be raised for new files without breaking
 * existing ones.
 */
export const DEFAULT_SCRYPT_LOG_N = 17;
export const DEFAULT_SCRYPT_R = 8;
export const DEFAULT_SCRYPT_P = 1;

/**
 * Size of the `ENC1` header extension payload. Layout (all fields fixed-size):
 *
 * | Offset | Size | Field |
 * |-------:|-----:|-------|
 * | 0      | 1    | cipher id ({@link CIPHER_AES_256_GCM}) |
 * | 1      | 1    | KDF id ({@link KDF_SCRYPT} or {@link KDF_HKDF_SHA256}) |
 * | 2      | 1    | scrypt log2(N) (0 for HKDF) |
 * | 3      | 1    | scrypt r (0 for HKDF) |
 * | 4      | 1    | scrypt p (0 for HKDF) |
 * | 5      | 3    | reserved, zero |
 * | 8      | 16   | salt |
 * | 24     | 12   | key-check nonce |
 * | 36     | 16   | key-check tag |
 *
 * The key check is an AES-GCM encryption of an empty plaintext whose AAD is
 * the whole file header except the key-check nonce, tag and the CRC32 that
 * follows them (see `headerAuthenticatedData` in `file-header.ts`). It tells a
 * wrong key apart from corruption at open time, and authenticates every
 * header byte: the KDF parameters, the salt, `dataStart` and every other
 * header extension, critical or ancillary.
 */
export const ENCRYPTION_EXTENSION_BYTES = 52;

/** Offset of the key-check nonce inside the `ENC1` payload. */
export const KEY_CHECK_NONCE_OFFSET = 24;
const KEY_CHECK_TAG_OFFSET = KEY_CHECK_NONCE_OFFSET + ENCRYPTION_NONCE_BYTES;
/**
 * Bytes of the `ENC1` record left out of the key check's AAD, starting at the
 * key-check nonce: nonce (12) + tag (16) + the record's CRC32 (4), which
 * depends on the tag.
 */
export const KEY_CHECK_EXCLUDED_BYTES = ENCRYPTION_NONCE_BYTES + ENCRYPTION_TAG_BYTES + 4;
const HKDF_INFO = Buffer.from("pocket-db/aes-256-gcm/v1", "utf8");
/** Nonces are drawn from a pre-filled random pool of this many nonces. */
const NONCE_POOL_NONCES = 1024;

/**
 * Key material accepted by the `encryptionKey` open option.
 *
 * - `string` — a passphrase, stretched with scrypt (deliberately slow).
 * - `Uint8Array` / `Buffer` of exactly 32 bytes — a raw, high-entropy key
 *   (e.g. from an OS keychain or a KMS), expanded with HKDF-SHA256 (fast).
 */
export type EncryptionKey = string | Uint8Array;

/** Scrypt cost parameters (only for passphrase keys). */
export interface ScryptParameters {
  logN: number;
  r: number;
  p: number;
}

/**
 * Validates `encryptionKey` and returns it unchanged.
 * @throws Error on an empty passphrase or a raw key that is not 32 bytes.
 */
export function assertEncryptionKey(key: unknown): EncryptionKey {
  if (typeof key === "string") {
    if (key.length === 0) {
      throw new Error("encryptionKey: a passphrase must not be empty.");
    }
    return key;
  }

  if (key instanceof Uint8Array) {
    if (key.byteLength !== ENCRYPTION_KEY_BYTES) {
      throw new Error(`encryptionKey: a raw key must be exactly ${ENCRYPTION_KEY_BYTES} bytes (got ${key.byteLength}).`);
    }
    return key;
  }

  throw new Error("encryptionKey must be a non-empty string (passphrase) or a 32-byte Uint8Array (raw key).");
}

/**
 * Derives the 32-byte data key from the caller's key material.
 *
 * @param key    Passphrase (scrypt) or raw 32-byte key (HKDF-SHA256).
 * @param kdfId  {@link KDF_SCRYPT} or {@link KDF_HKDF_SHA256}; must match the key type.
 * @param salt   16-byte salt from the encryption header.
 * @param scrypt Scrypt cost (ignored for HKDF).
 */
function deriveDataKey(key: EncryptionKey, kdfId: number, salt: Buffer, scrypt: ScryptParameters): Buffer {
  if (kdfId === KDF_SCRYPT) {
    if (typeof key !== "string") {
      throw new Error("pocket-db: this database is encrypted with a passphrase: pass encryptionKey as a string.");
    }

    const N = 2 ** scrypt.logN;
    // scrypt needs ~128 * N * r bytes; Node's default `maxmem` (32 MiB) is
    // below the default cost, so allow twice the requirement.
    return scryptSync(key.normalize("NFC"), salt, ENCRYPTION_KEY_BYTES, {
      N,
      r: scrypt.r,
      p: scrypt.p,
      maxmem: 256 * N * scrypt.r
    });
  }

  if (kdfId === KDF_HKDF_SHA256) {
    if (typeof key === "string") {
      throw new Error("pocket-db: this database is encrypted with a raw key: pass encryptionKey as a 32-byte Uint8Array.");
    }

    return Buffer.from(hkdfSync("sha256", key, salt, HKDF_INFO, ENCRYPTION_KEY_BYTES));
  }

  throw new Error(`pocket-db: unsupported key derivation function id ${kdfId}.`);
}

/**
 * Seals and opens record payloads of one encrypted file with AES-256-GCM.
 *
 * Holds the derived data key and the KDF parameters + salt it came from. A
 * cipher can be shared with a new file (`cloneToFile()` keeping the same key,
 * without a new key derivation): {@link extensionPayload} then writes the same
 * parameters and salt with a key check computed for the new file's header.
 */
export class RecordCipher {
  private readonly aad = Buffer.alloc(12);
  private noncePool = Buffer.alloc(0);
  private noncePoolOffset = 0;
  /** Long-lived AES-256-ECB cipher used by {@link peekPrefix}, created on first use. */
  private keystream: Cipher | null = null;
  private readonly counterBlock = Buffer.alloc(16);

  private constructor(
    private readonly key: Buffer,
    /** Bytes `[0, 24)` of the `ENC1` payload: cipher id, KDF id and parameters, salt. */
    private readonly parameters: Buffer
  ) {}

  /**
   * Creates the cipher of a **new** encrypted file: draws a random salt and
   * derives the data key. Write its header extension with
   * {@link extensionPayload} once the header layout is known.
   *
   * @param key    Caller's key material.
   * @param scrypt Scrypt cost for passphrases (defaults to the OWASP minimum).
   */
  static create(
    key: EncryptionKey,
    scrypt: ScryptParameters = { logN: DEFAULT_SCRYPT_LOG_N, r: DEFAULT_SCRYPT_R, p: DEFAULT_SCRYPT_P }
  ): RecordCipher {
    assertEncryptionKey(key);
    const kdfId = typeof key === "string" ? KDF_SCRYPT : KDF_HKDF_SHA256;
    const parameters = Buffer.alloc(KEY_CHECK_NONCE_OFFSET);

    parameters.writeUInt8(CIPHER_AES_256_GCM, 0);
    parameters.writeUInt8(kdfId, 1);
    if (kdfId === KDF_SCRYPT) {
      parameters.writeUInt8(scrypt.logN, 2);
      parameters.writeUInt8(scrypt.r, 3);
      parameters.writeUInt8(scrypt.p, 4);
    }
    randomFillSync(parameters, 8, ENCRYPTION_SALT_BYTES);

    const salt = parameters.subarray(8, 8 + ENCRYPTION_SALT_BYTES);
    return new RecordCipher(deriveDataKey(key, kdfId, salt, scrypt), parameters);
  }

  /**
   * Opens the cipher of an **existing** encrypted file from its `ENC1`
   * payload: derives the data key from `key` and the stored salt, then
   * verifies the key check against the file's header.
   *
   * @param payload           `ENC1` payload read from the file.
   * @param key               Caller's key material.
   * @param authenticatedData Header bytes covered by the key check
   *   (`headerAuthenticatedData`).
   * @throws Error "invalid encryption key" when the key check fails (wrong
   *   key, or a tampered header), or on an unsupported cipher/KDF.
   */
  static fromExtension(payload: Buffer, key: EncryptionKey, authenticatedData: Buffer): RecordCipher {
    assertEncryptionKey(key);

    if (payload.byteLength !== ENCRYPTION_EXTENSION_BYTES) {
      throw new Error(`Invalid Pocket DB file: ${ENCRYPTION_EXTENSION_ID} header extension has a wrong size.`);
    }

    const cipherId = payload.readUInt8(0);
    if (cipherId !== CIPHER_AES_256_GCM) {
      throw new Error(`pocket-db: unsupported cipher id ${cipherId}.`);
    }

    const kdfId = payload.readUInt8(1);
    const scrypt = { logN: payload.readUInt8(2), r: payload.readUInt8(3), p: payload.readUInt8(4) };
    if (kdfId === KDF_SCRYPT && (scrypt.logN < 1 || scrypt.logN > 30 || scrypt.r < 1 || scrypt.p < 1)) {
      throw new Error("Invalid Pocket DB file: invalid scrypt parameters in the encryption header.");
    }

    const salt = payload.subarray(8, 8 + ENCRYPTION_SALT_BYTES);
    const dataKey = deriveDataKey(key, kdfId, salt, scrypt);
    const decipher = createDecipheriv(
      "aes-256-gcm",
      dataKey,
      payload.subarray(KEY_CHECK_NONCE_OFFSET, KEY_CHECK_NONCE_OFFSET + ENCRYPTION_NONCE_BYTES)
    );

    decipher.setAAD(authenticatedData);
    decipher.setAuthTag(payload.subarray(KEY_CHECK_TAG_OFFSET, KEY_CHECK_TAG_OFFSET + ENCRYPTION_TAG_BYTES));

    try {
      decipher.final();
    } catch {
      throw new Error("pocket-db: invalid encryption key (or tampered file header).");
    }

    return new RecordCipher(dataKey, Buffer.from(payload.subarray(0, KEY_CHECK_NONCE_OFFSET)));
  }

  /**
   * Builds the `ENC1` header extension payload for a file whose header bytes
   * covered by the key check are `authenticatedData`: parameters and salt,
   * then a fresh key-check nonce and tag. The excluded bytes (nonce, tag,
   * CRC32) never influence `authenticatedData`, so a header can be encoded
   * once with a placeholder payload, its authenticated data taken, and the
   * real payload written in place.
   */
  extensionPayload(authenticatedData: Buffer): Buffer {
    const payload = Buffer.alloc(ENCRYPTION_EXTENSION_BYTES);
    const nonce = randomBytes(ENCRYPTION_NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);

    this.parameters.copy(payload, 0);
    cipher.setAAD(authenticatedData);
    cipher.final();
    nonce.copy(payload, KEY_CHECK_NONCE_OFFSET);
    cipher.getAuthTag().copy(payload, KEY_CHECK_TAG_OFFSET);
    return payload;
  }

  /** Placeholder `ENC1` payload (parameters and salt, zero key check) used to lay out a header. */
  placeholderPayload(): Buffer {
    const payload = Buffer.alloc(ENCRYPTION_EXTENSION_BYTES);
    this.parameters.copy(payload, 0);
    return payload;
  }

  /**
   * `true` when `other` uses the same data key (constant-time comparison).
   * Used by tests and by `cloneToFile()` sanity checks.
   */
  hasSameKey(other: RecordCipher): boolean {
    return timingSafeEqual(this.key, other.key);
  }

  /**
   * Encrypts `payload` for the record `identifier` written at `offset`.
   * Returns `[nonce][ciphertext][tag]`, {@link ENCRYPTION_OVERHEAD_BYTES}
   * longer than `payload`.
   */
  seal(identifier: Buffer, payload: Buffer, offset: number): Buffer {
    const sealed = Buffer.allocUnsafe(payload.byteLength + ENCRYPTION_OVERHEAD_BYTES);
    const nonce = sealed.subarray(0, ENCRYPTION_NONCE_BYTES);

    this.nextNonce(nonce);

    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(this.recordAad(identifier, offset));

    const head = cipher.update(payload);
    head.copy(sealed, ENCRYPTION_NONCE_BYTES);
    // GCM is a stream mode: `final()` returns no extra bytes.
    cipher.final();
    cipher.getAuthTag().copy(sealed, ENCRYPTION_NONCE_BYTES + payload.byteLength);

    return sealed;
  }

  /**
   * Decrypts and authenticates a sealed payload of the record `identifier`
   * stored at `offset`.
   *
   * @throws Error when the payload is too short or fails authentication
   *   (corrupted, tampered with, moved to another offset or relabelled).
   */
  open(identifier: Buffer, sealed: Buffer, offset: number): Buffer {
    if (sealed.byteLength < ENCRYPTION_OVERHEAD_BYTES) {
      throw new Error(`pocket-db: encrypted record at offset ${offset} is too short.`);
    }

    const tagStart = sealed.byteLength - ENCRYPTION_TAG_BYTES;
    const decipher = createDecipheriv("aes-256-gcm", this.key, sealed.subarray(0, ENCRYPTION_NONCE_BYTES));

    decipher.setAAD(this.recordAad(identifier, offset));
    decipher.setAuthTag(sealed.subarray(tagStart));

    const plaintext = decipher.update(sealed.subarray(ENCRYPTION_NONCE_BYTES, tagStart));

    try {
      decipher.final();
    } catch {
      throw new Error(
        `pocket-db: encrypted record at offset ${offset} failed authentication ` +
        "(corrupted, tampered with, or moved)."
      );
    }

    return plaintext;
  }

  /**
   * Decrypts the first `length` (at most 16) plaintext bytes of a sealed
   * payload **without authenticating it**. Used by replay to read the
   * identity of a `put1` record (collection id + document id, 16 bytes)
   * without paying a full GCM decryption of the document body.
   *
   * GCM encrypts with AES-CTR, the first plaintext block being XORed with
   * `AES_K(nonce || 0x00000002)`; that keystream block is computed here with
   * one long-lived ECB cipher, so the cost is one AES block per record
   * instead of a cipher setup + full decryption + tag check.
   *
   * The result is unauthenticated: a tampered identity is only detected when
   * the record body is read (every read goes through {@link open}) or by
   * `verify()`. See ADR 0025, "Replay identity peek", for why this never lets
   * forged data through.
   */
  peekPrefix(sealed: Buffer, length: number): Buffer {
    if (length > 16 || sealed.byteLength < ENCRYPTION_OVERHEAD_BYTES + length) {
      throw new Error("pocket-db: cannot peek past the first block of a sealed payload.");
    }

    if (this.keystream === null) {
      this.keystream = createCipheriv("aes-256-ecb", this.key, null);
      this.keystream.setAutoPadding(false);
    }

    sealed.copy(this.counterBlock, 0, 0, ENCRYPTION_NONCE_BYTES);
    this.counterBlock.writeUInt32BE(2, ENCRYPTION_NONCE_BYTES);
    const keystream = this.keystream.update(this.counterBlock);
    const plaintext = Buffer.allocUnsafe(length);

    for (let i = 0; i < length; i++) {
      plaintext[i] = sealed[ENCRYPTION_NONCE_BYTES + i] ^ keystream[i];
    }

    return plaintext;
  }

  /** AAD of a record: identifier + 8-byte big-endian offset (reused buffer). */
  private recordAad(identifier: Buffer, offset: number): Buffer {
    identifier.copy(this.aad, 0, 0, 4);
    // Two 32-bit halves instead of writeBigUInt64BE: no BigInt per record.
    this.aad.writeUInt32BE(Math.floor(offset / 0x1_0000_0000), 4);
    this.aad.writeUInt32BE(offset >>> 0, 8);
    return this.aad;
  }

  /**
   * Writes a fresh random nonce into `target`. Nonces come from a pool filled
   * by one `randomFillSync` call per {@link NONCE_POOL_NONCES} nonces, which
   * is cheaper than one CSPRNG call per record. Random 96-bit nonces are safe
   * up to about 2^32 records sealed under one key (see ADR 0025).
   */
  private nextNonce(target: Buffer): void {
    if (this.noncePoolOffset >= this.noncePool.byteLength) {
      this.noncePool = randomBytes(NONCE_POOL_NONCES * ENCRYPTION_NONCE_BYTES);
      this.noncePoolOffset = 0;
    }

    this.noncePool.copy(target, 0, this.noncePoolOffset, this.noncePoolOffset + ENCRYPTION_NONCE_BYTES);
    this.noncePoolOffset += ENCRYPTION_NONCE_BYTES;
  }
}
