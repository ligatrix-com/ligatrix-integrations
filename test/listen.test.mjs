import { test } from "node:test";
import assert from "node:assert/strict";
import { createWebhookServer } from "../src/listen.mjs";
import { createPipeline } from "../src/pipeline.mjs";
import { CURRENT, T0, payload, scriptedFetch, signed, streamBody, tempDir } from "../test-support/helpers.mjs";

async function withListener(steps, fn, { maxBytes } = {}) {
  const now = T0 * 1000;
  const clock = { now: () => now, sleep: async () => {} };
  const pipeline = createPipeline({
    storeDir: await tempDir(),
    sources: { crm: { secrets: [CURRENT] }, forms: { secrets: [CURRENT] } },
    portal: { url: "http://portal.test", token: "t" },
    retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1, timeoutMs: 1000 },
    fetch: scriptedFetch(steps).fetch,
    clock,
  });
  const outcomes = [];
  const server = createWebhookServer({ pipeline, clock, maxBytes, onOutcome: (o) => outcomes.push(o) });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn({ base, outcomes, pipeline });
  } finally {
    server.closeAllConnections?.();
    await new Promise((done) => server.close(done));
  }
}

const post = async (base, source, webhook) => {
  const res = await fetch(`${base}/webhooks/${source}`, { method: "POST", headers: webhook.headers, body: webhook.body });
  return { status: res.status, body: await res.json() };
};

test("a fresh webhook is delivered (200); the same again is a duplicate (200)", async () => {
  await withListener([201], async ({ base, outcomes }) => {
    const webhook = signed("crm");
    assert.deepEqual(await post(base, "crm", webhook), { status: 200, body: { result: "delivered" } });
    assert.deepEqual(await post(base, "crm", webhook), { status: 200, body: { result: "duplicate" } });
    assert.deepEqual(outcomes.map((o) => o.result), ["delivered", "duplicate"]);
  });
});

test("a bad signature is 401 and dead-lettered, so the sender knows and nothing is lost", async () => {
  await withListener([201], async ({ base, pipeline }) => {
    const result = await post(base, "crm", signed("crm", { secrets: ["the-wrong-key-entirely"] }));
    assert.deepEqual(result, { status: 401, body: { result: "dead-lettered", error: "signature does not match", deadLetterId: "DLQ-0001" } });
    const entry = await pipeline.deadLetters.get("DLQ-0001");
    assert.equal(entry.webhook.receivedAt, "2026-11-24T12:00:00.000Z");
  });
});

test("an old signature is 401: the live window is measured from arrival", async () => {
  await withListener([201], async ({ base }) => {
    const result = await post(base, "crm", signed("crm", { t: T0 - 3600 }));
    assert.equal(result.status, 401);
    assert.match(result.body.error, /signed 3600 s ago/);
  });
});

test("a verified payload that cannot become a request is 400", async () => {
  await withListener([201], async ({ base }) => {
    const data = payload("crm");
    data.data.deal.amount = "a lot";
    assert.equal((await post(base, "crm", signed("crm", { data }))).status, 400);
  });
});

test("a delivery that fails is 200 with its dead-letter id: ours to replay, not the sender's to resend", async () => {
  await withListener([503], async ({ base }) => {
    assert.deepEqual(await post(base, "forms", signed("forms")), { status: 200, body: { result: "dead-lettered", deadLetterId: "DLQ-0001" } });
  });
});

test("health, unknown paths, unknown sources, other methods and oversized bodies", async () => {
  await withListener([201], async ({ base }) => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/webhooks/mailer`, { method: "POST", body: "{}" })).status, 404);
    assert.equal((await fetch(`${base}/other`, { method: "POST", body: "{}" })).status, 404);
    const get = await fetch(`${base}/webhooks/crm`);
    assert.deepEqual([get.status, get.headers.get("allow")], [405, "POST"]);
    const big = await fetch(`${base}/webhooks/crm`, { method: "POST", body: "x".repeat(5000) });
    assert.equal(big.status, 413);
    assert.equal((await fetch(`${base}/health`)).status, 200, "still answering afterwards");
  }, { maxBytes: 4096 });
});

test("a body that keeps coming past twice the limit is cut off, not read to its end", async () => {
  await withListener([201], async ({ base, outcomes }) => {
    const total = 64 * 1024 * 1024;
    const sent = await streamBody(`${base}/webhooks/crm`, { total, headers: { "content-type": "application/json" } });
    assert.ok(sent.written < total, `the listener read all ${sent.written} bytes`);
    assert.ok(sent.status === 413 || sent.status === null, `answered ${sent.status}`);
    assert.deepEqual(outcomes, [], "nothing reached the pipeline");
    assert.equal((await fetch(`${base}/health`)).status, 200, "still answering afterwards");
  }, { maxBytes: 4096 });
});

test("createWebhookServer needs a pipeline", () => {
  assert.throws(() => createWebhookServer({}), /needs a pipeline/);
});
