// A stand-in for the portal's intake API, implementing its contract exactly:
//
//   POST /api/requests   Authorization: Bearer <token>, Idempotency-Key: <externalId>
//   201 { id, status: "submitted", duplicate: false }   a new request
//   200 { id, status, duplicate: true }                  a key seen before; nothing is written twice
//   400 { errors: [{ path, message }] }                  an invalid body or a missing or wrong key
//   401                                                  a missing or wrong token
//
// It keeps requests in memory and can be told to answer 503 to the first
// attempts for a key, to show a retry. The example and the tests use it; it
// is not the portal.

import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { loadSchemas } from "./schema.mjs";

const MAX_BODY = 1024 * 1024;

const digest = (text) => createHash("sha256").update(String(text)).digest();

/** Constant-time check of a presented token against the expected one, whatever their lengths. */
export function tokenMatches(presented, expected) {
  return typeof presented === "string" && timingSafeEqual(digest(presented), digest(expected));
}

function send(res, status, body) {
  const text = body === undefined ? "" : `${JSON.stringify(body)}\n`;
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

const problem = (path, message) => ({ errors: [{ path, message }] });

/**
 * @param options.token     the bearer token it accepts (required)
 * @param options.failures  { <idempotency key>: <how many attempts to answer 503> }
 */
export function createReceiver({ token, failures = {} } = {}) {
  if (!token) throw new Error("createReceiver needs a token");
  const byKey = new Map();
  const requests = [];
  const log = [];
  const remaining = new Map(Object.entries(failures));

  async function handle(req, res) {
    const path = new URL(req.url, "http://receiver").pathname;
    if (path !== "/api/requests") return send(res, 404, problem("", "not found"));
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return send(res, 405, problem("", "only POST is accepted"));
    }
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
    if (!auth || !tokenMatches(auth[1], token)) return send(res, 401, problem("", "missing or wrong bearer token"));

    const key = req.headers["idempotency-key"];
    const left = key ? remaining.get(key) ?? 0 : 0;
    if (left > 0) {
      remaining.set(key, left - 1);
      return send(res, 503, problem("", "temporarily unavailable"));
    }

    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return send(res, 400, problem("", "Content-Type must be application/json"));
    const chunks = [];
    let size = 0;
    // Read to the end even when over the limit, so the client gets the answer
    // instead of a reset connection; past the limit, chunks are dropped.
    for await (const chunk of req) {
      size += chunk.length;
      if (size <= MAX_BODY) chunks.push(chunk);
    }
    if (size > MAX_BODY) return send(res, 400, problem("", `body is larger than ${MAX_BODY} bytes`));
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return send(res, 400, problem("", "body is not JSON"));
    }
    const { validate } = await loadSchemas();
    const result = validate("intake-request", body);
    if (!result.ok) return send(res, 400, { errors: result.errors });
    if (!key) return send(res, 400, problem("", "the Idempotency-Key header is required"));
    if (key !== body.externalId) return send(res, 400, problem("/externalId", "must equal the Idempotency-Key header"));

    const seen = byKey.get(key);
    if (seen) return send(res, 200, { id: seen.id, status: seen.status, duplicate: true });
    const record = { id: `REQ-${String(requests.length + 1).padStart(4, "0")}`, status: "submitted", request: body };
    requests.push(record);
    byKey.set(key, record);
    return send(res, 201, { id: record.id, status: record.status, duplicate: false });
  }

  const server = createServer((req, res) => {
    const entry = { method: req.method, key: req.headers["idempotency-key"] };
    res.on("finish", () => log.push({ ...entry, status: res.statusCode }));
    handle(req, res).catch((error) => {
      if (!res.headersSent) send(res, 500, problem("", error.message));
      else res.destroy();
    });
  });

  return {
    server,
    requests,
    log,
    /** Start listening; resolves to the base address, e.g. http://127.0.0.1:53211. */
    listen(port = 0, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const { address, port: bound } = server.address();
          resolve(`http://${address.includes(":") ? `[${address}]` : address}:${bound}`);
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}
