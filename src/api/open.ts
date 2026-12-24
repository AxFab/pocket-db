import { FileLock } from "../storage/file-lock.js";
import { FileStorage } from "../storage/file-storage.js";
import { DEFAULT_MAX_READ_BYTES } from "../storage/windowed-reader.js";
import { assertEncryptionKey } from "../storage/encryption.js";
import {
  getEncoder,
  SERIALIZATION_FORMAT_AMF3,
  SERIALIZATION_FORMAT_BSON,
  SERIALIZATION_FORMAT_JSON
} from "../storage/encoding/index.js";
import { PocketDatabase } from "./database.js";
import type { Database, OpenOptions } from "./types.js";

const DEFAULT_DATABASE_PATH = "pocket.db";

export function open(options: OpenOptions = {}): Database {
  const dbPath = options.path ?? DEFAULT_DATABASE_PATH;

  // When creating a new file, respect the caller's serialization preference.
  // When opening an existing file, the format is read from the header and this
  // option is ignored (FileStorage.open handles that path).
  const requestedFormatByte =
    options.serialization === "bson" ? SERIALIZATION_FORMAT_BSON
    : options.serialization === "amf3" ? SERIALIZATION_FORMAT_AMF3
    : SERIALIZATION_FORMAT_JSON;

  const lock = FileLock.acquire(dbPath);
  let storage: FileStorage | undefined;

  try {
    storage = FileStorage.open(
      dbPath,
      options.durability ?? "relaxed",
      requestedFormatByte,
      options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES,
      options.encryptionKey === undefined ? undefined : { key: assertEncryptionKey(options.encryptionKey) }
    );
    const encoder = getEncoder(storage.serializationFormat);
    return new PocketDatabase(storage, lock, encoder, { verify: options.verify ?? false });
  } catch (err) {
    // Always release the file descriptor and the lock if anything goes wrong
    // during open/init (e.g. a unique conflict found by the index backfill),
    // so a failed open neither leaks a descriptor nor leaves the file locked.
    storage?.close();
    lock.release();
    throw err;
  }
}

/**
 * Convenience alias for `open()` that accepts a path string as the first
 * argument instead of an options object.
 *
 * ```ts
 * import { pocketDb } from "@axfab/pocket-db";
 * const db = pocketDb("./data.pdb");
 * ```
 *
 * When the first argument is a string it is treated as `options.path`.
 * The optional second argument is the same `OpenOptions` object (without
 * `path`, since it is already provided positionally).
 */
export function pocketDb(path: string, options?: Omit<OpenOptions, "path">): Database;
export function pocketDb(options?: OpenOptions): Database;
export function pocketDb(
  pathOrOptions?: string | OpenOptions,
  options?: Omit<OpenOptions, "path">
): Database {
  if (typeof pathOrOptions === "string") {
    return open({ ...options, path: pathOrOptions });
  }
  return open(pathOrOptions ?? {});
}
