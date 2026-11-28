import { test } from "node:test";
import assert from "node:assert/strict";
import { backoffDelay, classify, deliver, intakeUrl, retryAfterMs, RETRY_DEFAULTS } from "../src/deliver.mjs";
import { fakeClock, networkError, scriptedFetch } from "../test-support/helpers.mjs";

const request = {
  externalId: "crm:evt-1",
  source: "crm",
  type: "purchase",
  title: "Racking for bay 4",
  requester: { role: "Account manager" },
  occurredAt: "2026-11-24T12:00:00Z",
};
const portal = { url: "http://portal.test", token: "intake-token" };

async function send(steps, options = {}) {
  const { fetch, calls } = scriptedFetch(steps);
  const clock = fakeClock();
  const result = await deliver(request, { ...portal, fetch, clock, random: () => 0.5, ...options });
  return { result, calls, sleeps: clock.sleeps };
}

test("the contract's statuses: 2xx delivered, 429 and 5xx retried, every other 4xx final", () => {
  for (const status of [200, 201, 202, 204]) assert.equal(classify(status), "delivered", String(status));
  for (const status of [429, 500, 502, 503, 504, 599]) assert.equal(classify(status), "retry", String(status));
  for (const status of [400, 401, 403, 404, 408, 409, 413, 422]) assert.equal(classify(status), "final", String(status));
});

test("each delivery carries the bearer token, the Idempotency-Key and the request as JSON", async () => {
  const { result, calls } = await send([201]);
  assert.deepEqual(result, { ok: true, requestId: "REQ-0001", duplicate: false, attempts: 1, lastStatus: 201, history: [{ attempt: 1, status: 201 }] });
  assert.equal(calls[0].url, "http://portal.test/api/requests");
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(calls[0].headers, { "content-type": "application/json", authorization: "Bearer intake-token", "idempotency-key": "crm:evt-1" });
  assert.deepEqual(JSON.parse(calls[0].body), request);
});

test("200 with duplicate: true is delivered, and says the portal already had it", async () => {
  const { result } = await send([{ status: 200, body: { id: "REQ-0007", status: "submitted", duplicate: true } }]);
  assert.deepEqual([result.ok, result.requestId, result.duplicate], [true, "REQ-0007", true]);
});

test("503 then 201: retried with a backoff wait, every attempt with the same key", async () => {
  const { result, calls, sleeps } = await send([503, 503, 201]);
  assert.deepEqual([result.ok, result.attempts], [true, 3]);
  assert.deepEqual(result.history.map((h) => h.status), [503, 503, 201]);
  assert.deepEqual(sleeps, [375, 750]); // base 500: step 500 then 1000, half fixed plus half times 0.5
  assert.ok(calls.every((call) => call.headers["idempotency-key"] === "crm:evt-1"));
});

test("429 is retried and its Retry-After is respected, up to the cap", async () => {
  const { result, sleeps } = await send([{ status: 429, headers: { "retry-after": "7" } }, 201]);
  assert.equal(result.ok, true);
  assert.deepEqual(sleeps, [7000]);
  const capped = await send([{ status: 429, headers: { "retry-after": "3600" } }, 201]);
  assert.deepEqual(capped.sleeps, [RETRY_DEFAULTS.maxDelayMs]);
});

test("a network error is retried", async () => {
  const { result } = await send([networkError(), networkError("ECONNRESET"), 201]);
  assert.deepEqual([result.ok, result.attempts], [true, 3]);
  assert.deepEqual(result.history.map((h) => h.error ?? h.status), ["network error: ECONNREFUSED", "network error: ECONNRESET", 201]);
});

test("a portal that does not answer in time is retried", async () => {
  // A real request in flight holds a socket open; this stand-in holds a timer, so the process waits for the abort.
  const hang = (_call, init) => new Promise((_, reject) => {
    const alive = setInterval(() => {}, 1000);
    init.signal.addEventListener("abort", () => { clearInterval(alive); reject(init.signal.reason); });
  });
  const { result } = await send([hang, 201], { retry: { timeoutMs: 30 } });
  assert.deepEqual([result.ok, result.history[0].error], [true, "no answer within 30 ms"]);
});

test("400 is final: no retry, and the portal's errors are in the reason", async () => {
  const { result, calls, sleeps } = await send([{ status: 400, body: { errors: [{ path: "/title", message: "must be at least 3 characters" }] } }, 201]);
  assert.deepEqual([result.ok, result.final, result.attempts, calls.length, sleeps.length], [false, true, 1, 1, 0]);
  assert.equal(result.reason, "portal answered 400: /title must be at least 3 characters");
});

test("401, 403, 404 and 422 are final", async () => {
  for (const status of [401, 403, 404, 422]) {
    const { result, calls } = await send([status, 201]);
    assert.deepEqual([result.ok, result.final, calls.length, result.lastStatus], [false, true, 1, status], String(status));
  }
});

test("retries stop at maxAttempts and say why", async () => {
  const { result, calls, sleeps } = await send([503]);
  assert.deepEqual([result.ok, result.final, result.attempts, calls.length, sleeps.length], [false, false, 5, 5, 4]);
  assert.equal(result.reason, "gave up after 5 attempts, last: portal answered 503");
  const two = await send([503], { retry: { maxAttempts: 2 } });
  assert.equal(two.calls.length, 2);
});

test("backoff doubles per attempt, is capped, and its jitter stays in the upper half", () => {
  const policy = { baseDelayMs: 100, maxDelayMs: 1000 };
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => backoffDelay(n, policy, () => 0)), [50, 100, 200, 400, 500, 500]);
  for (let attempt = 1; attempt <= 12; attempt++) {
    const step = Math.min(1000, 100 * 2 ** (attempt - 1));
    for (const r of [0, 0.25, 0.5, 0.999999]) {
      const delay = backoffDelay(attempt, policy, () => r);
      assert.ok(delay >= step / 2 && delay < step, `attempt ${attempt}, random ${r}: ${delay}`);
    }
  }
});

test("jitter spreads retries: many senders do not all wait the same", () => {
  const waits = new Set(Array.from({ length: 50 }, () => backoffDelay(3, { baseDelayMs: 1000, maxDelayMs: 30_000 })));
  assert.ok(waits.size > 20);
});

test("Retry-After is read as seconds or as an HTTP date", () => {
  const now = Date.parse("2026-11-24T12:00:00Z");
  assert.equal(retryAfterMs("3", now), 3000);
  assert.equal(retryAfterMs("Tue, 24 Nov 2026 12:00:10 GMT", now), 10_000);
  assert.equal(retryAfterMs("Tue, 24 Nov 2026 11:00:00 GMT", now), 0);
  assert.equal(retryAfterMs("soon", now), undefined);
  assert.equal(retryAfterMs(null, now), undefined);
});

test("the intake address is built from the portal's base address", () => {
  assert.equal(intakeUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080/api/requests");
  assert.equal(intakeUrl("https://ops.corvane.example/portal/"), "https://ops.corvane.example/portal/api/requests");
  assert.throws(() => intakeUrl("ftp://x"), /http or https/);
  assert.throws(() => intakeUrl("not a url"), /Invalid URL/);
});

test("deliver refuses to start without an address or a token", async () => {
  await assert.rejects(deliver(request, { token: "t" }), /portal address/);
  await assert.rejects(deliver(request, { url: "http://x" }), /intake token/);
});

test("a 2xx with a body that is not JSON is still delivered", async () => {
  const plain = async () => new Response("created", { status: 201 });
  const result = await deliver(request, { ...portal, fetch: plain, clock: fakeClock(), random: () => 0.5 });
  assert.deepEqual([result.ok, result.requestId, result.lastStatus], [true, undefined, 201]);
});
