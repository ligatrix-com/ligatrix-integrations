// The live endpoint: POST /webhooks/<source> takes a webhook as the source
// sends it and runs it through the pipeline, measuring its replay window from
// the moment it arrived. GET /health answers 200.
//
// What the source is told:
//   200  delivered, a duplicate dropped, an event type that is not used, or
//        a delivery that failed and is now in the dead-letter queue (it is
//        ours to replay, so the source must not keep sending it)
//   401  the signature or its timestamp was refused (and dead-lettered)
//   400  the payload verified but cannot become a request (and dead-lettered)
//   404  an unknown path or source; 413 a body over the limit

import { createServer } from "node:http";
import { SOURCES } from "./sources/index.mjs";

export const MAX_WEBHOOK_BYTES = 1024 * 1024;

function send(res, status, body) {
  const text = `${JSON.stringify(body)}\n`;
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

/** An HTTP server that feeds webhooks into `pipeline` (see createPipeline). */
export function createWebhookServer({ pipeline, clock = { now: () => Date.now() }, maxBytes = MAX_WEBHOOK_BYTES, onOutcome } = {}) {
  if (!pipeline) throw new Error("createWebhookServer needs a pipeline");

  async function handle(req, res) {
    const path = new URL(req.url, "http://listener").pathname;
    if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true });
    const m = /^\/webhooks\/([a-z][a-z0-9-]{1,31})$/.exec(path);
    if (!m || !Object.hasOwn(SOURCES, m[1])) return send(res, 404, { error: "not found" });
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return send(res, 405, { error: "only POST is accepted" });
    }
    const chunks = [];
    let size = 0;
    // Read to the end even when over the limit, so the sender gets the 413
    // instead of a reset connection; past the limit, chunks are dropped.
    for await (const chunk of req) {
      size += chunk.length;
      if (size <= maxBytes) chunks.push(chunk);
    }
    if (size > maxBytes) return send(res, 413, { error: `body is larger than ${maxBytes} bytes` });
    const arrived = clock.now();
    const webhook = {
      source: m[1],
      receivedAt: new Date(arrived).toISOString(),
      headers: Object.fromEntries(Object.entries(req.headers).filter(([, v]) => typeof v === "string")),
      body: Buffer.concat(chunks).toString("utf8"),
    };
    const outcome = await pipeline.handle(webhook, { windowFrom: arrived });
    onOutcome?.(outcome);
    if (outcome.result === "dead-lettered" && outcome.stage === "verify") {
      return send(res, 401, { result: outcome.result, error: outcome.reason, deadLetterId: outcome.deadLetterId });
    }
    if (outcome.result === "dead-lettered" && outcome.stage === "normalise") {
      return send(res, 400, { result: outcome.result, error: outcome.reason, deadLetterId: outcome.deadLetterId });
    }
    return send(res, 200, { result: outcome.result, ...(outcome.deadLetterId ? { deadLetterId: outcome.deadLetterId } : {}) });
  }

  return createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!res.headersSent) send(res, 500, { error: error.message });
      else res.destroy();
    });
  });
}
