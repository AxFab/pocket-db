/**
 * A small local JSON API over `node:http`, with no framework and no database
 * server: the kind of backend a dashboard, a home-automation script or a
 * prototype needs.
 *
 * Shows MongoDB-style queries built from the query string, keyset pagination
 * on `_id` (`find({ _id: { $gt: last } }).sort({ _id: 1 }).limit(n)`), and a
 * clean `close()` on shutdown so the file lock is released.
 *
 * Usage (from the repository root, after `npm run build`):
 *
 *   npx tsx examples/json-api.ts
 *   curl -X POST localhost:3000/notes -d '{"text":"hello","tag":"demo"}'
 *   curl 'localhost:3000/notes?tag=demo&limit=10'
 *   curl 'localhost:3000/notes?after=<last _id>'
 *
 * Data is kept in `notes.pdb` in the current directory.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pocketDb } from "@axfab/pocket-db";

const PORT = Number(process.env.PORT ?? 3000);

const db = pocketDb("./notes.pdb");
const notes = db.collection("notes");
if (!notes.existsIndex("tag")) {
  notes.createIndex("tag", { type: "string" });
}

/**
 * Reads and parses a JSON request body.
 * @param request Incoming HTTP request.
 */
async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of request) raw += chunk;
  return JSON.parse(raw || "{}");
}

/**
 * Writes a JSON response.
 * @param response Outgoing HTTP response.
 * @param status HTTP status code.
 * @param value Value to serialize.
 */
function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://localhost:${PORT}`);
  try {
    if (url.pathname === "/notes" && request.method === "POST") {
      const body = await readJson(request);
      const { insertedId } = notes.insertOne({ text: String(body.text ?? ""), tag: body.tag ?? null, createdAt: Date.now() });
      return send(response, 201, { _id: insertedId });
    }
    if (url.pathname === "/notes" && request.method === "GET") {
      // Build the filter from the query string; `after` drives keyset pagination.
      const filter: Record<string, unknown> = {};
      const tag = url.searchParams.get("tag");
      const after = url.searchParams.get("after");
      if (tag) filter.tag = tag;
      if (after) filter._id = { $gt: after };
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 20), 100);
      return send(response, 200, notes.find(filter).sort({ _id: 1 }).limit(limit).toArray());
    }
    send(response, 404, { error: "not found" });
  } catch (error) {
    send(response, 400, { error: (error as Error).message });
  }
});

server.listen(PORT, () => console.log(`Notes API on http://localhost:${PORT}`));

// Release the file lock on Ctrl+C.
process.on("SIGINT", () => {
  server.close();
  db.close();
  process.exit(0);
});
