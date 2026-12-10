/**
 * A persistent HTTP response cache with a time-to-live, for scrapers and
 * scripts that hit the same URLs again and again.
 *
 * Shows a unique string index used as a lookup key, a number index used for a
 * range query (expired entries), `replaceOne` to refresh an entry, and
 * `compact()` to reclaim the space left by replaced and deleted records.
 *
 * Usage (from the repository root, after `npm run build`):
 *
 *   npx tsx examples/fetch-cache.ts https://example.com
 *
 * Run it twice: the second call is served from `fetch-cache.pdb`.
 */
import { pocketDb } from "@axfab/pocket-db";

/** How long a cached response stays fresh, in milliseconds. */
const TTL_MS = 60 * 60 * 1000;

const db = pocketDb("./fetch-cache.pdb");
const pages = db.collection("pages");

if (!pages.existsIndex("url")) {
  pages.createIndex("url", { type: "string", unique: true });
}
if (!pages.existsIndex("expiresAt")) {
  pages.createIndex("expiresAt", { type: "number" });
}

/**
 * Returns the body of `url`, from the cache when a fresh copy exists,
 * otherwise from the network (and stores it).
 * @param url Absolute URL to fetch.
 */
async function cachedFetch(url: string): Promise<{ body: string; fromCache: boolean }> {
  const now = Date.now();
  const cached = pages.findOne({ url, expiresAt: { $gt: now } });
  if (cached) {
    return { body: cached.body as string, fromCache: true };
  }

  const response = await fetch(url);
  const entry = { url, status: response.status, body: await response.text(), expiresAt: now + TTL_MS };

  const stale = pages.findOne({ url });
  if (stale) {
    pages.replaceOne({ ...entry, _id: stale._id as string });   // keep one document per URL
  } else {
    pages.insertOne(entry);
  }
  return { body: entry.body, fromCache: false };
}

/** Deletes expired entries and compacts the file when there was something to delete. */
function evictExpired(): void {
  const { deletedCount } = pages.deleteMany({ expiresAt: { $lte: Date.now() } });
  if (deletedCount > 0) {
    db.compact();
  }
}

try {
  const url = process.argv[2] ?? "https://example.com";
  evictExpired();
  const { body, fromCache } = await cachedFetch(url);
  console.log(`${url}: ${body.length} characters (${fromCache ? "cache hit" : "fetched"})`);
} finally {
  db.close();
}
