import { test } from "node:test";
import assert from "node:assert/strict";
import { createReceiver, tokenMatches } from "../src/receiver.mjs";
import { streamBody } from "../test-support/helpers.mjs";

const TOKEN = "receiver-test-token";
const request = (overrides = {}) => ({
  externalId: "crm:evt-1",
  source: "crm",
  type: "purchase",
  title: "Racking for bay 4",
  requester: { role: "Account manager" },
  occurredAt: "2026-11-24T12:00:00Z",
  ...overrides,
});

async function withReceiver(options, fn) {
  const receiver = createReceiver({ token: TOKEN, ...options });
  const base = await receiver.listen();
  try {
    return await fn(receiver, base);
  } finally {
    await receiver.close();
  }
}

async function post(base, { body = request(), token = TOKEN, key = body?.externalId, type = "application/json", path = "/api/requests", method = "POST" } = {}) {
  const headers = {};
  if (type) headers["content-type"] = type;
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (key) headers["idempotency-key"] = key;
  const init = { method, headers };
  if (method === "POST") init.body = typeof body === "string" ? body : JSON.stringify(body);
  const res = await fetch(`${base}${path}`, init);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined, headers: res.headers };
}

test("a new request is answered 201 with its id; the same key again is 200 duplicate", async () => {
  await withReceiver({}, async (receiver, base) => {
    assert.deepEqual(await post(base).then((r) => [r.status, r.body]), [201, { id: "REQ-0001", status: "submitted", duplicate: false }]);
    assert.deepEqual(await post(base).then((r) => [r.status, r.body]), [200, { id: "REQ-0001", status: "submitted", duplicate: true }]);
    const second = await post(base, { body: request({ externalId: "crm:evt-2" }) });
    assert.deepEqual([second.status, second.body.id], [201, "REQ-0002"]);
    assert.equal(receiver.requests.length, 2, "the duplicate wrote nothing");
    assert.deepEqual(receiver.log.map((e) => e.status), [201, 200, 201]);
  });
});

test("a missing or wrong bearer token is 401, before anything else is looked at", async () => {
  await withReceiver({}, async (receiver, base) => {
    for (const token of [null, "", "wrong", `${TOKEN}x`, TOKEN.slice(1)]) {
      assert.equal((await post(base, { token, body: "not json" })).status, 401, String(token));
    }
    const lower = await fetch(`${base}/api/requests`, { method: "POST", headers: { authorization: `bearer ${TOKEN}` }, body: "{}" });
    assert.equal(lower.status, 401);
    assert.equal(receiver.requests.length, 0);
  });
});

test("an invalid body is 400 with each error's JSON Pointer", async () => {
  await withReceiver({}, async (_receiver, base) => {
    const result = await post(base, { body: request({ title: "x", type: "invoice" }) });
    assert.equal(result.status, 400);
    assert.deepEqual(result.body.errors.map((e) => e.path).sort(), ["/title", "/type"]);
    assert.deepEqual((await post(base, { body: "{oops", key: "crm:evt-1" })).body, { errors: [{ path: "", message: "body is not JSON" }] });
    assert.equal((await post(base, { type: "text/plain" })).status, 400);
    assert.equal((await post(base, { type: null })).status, 400);
  });
});

test("the Idempotency-Key is required and must equal the externalId", async () => {
  await withReceiver({}, async (receiver, base) => {
    const missing = await post(base, { key: null });
    assert.deepEqual([missing.status, missing.body.errors[0].message], [400, "the Idempotency-Key header is required"]);
    const other = await post(base, { key: "crm:evt-9" });
    assert.deepEqual([other.status, other.body.errors[0].path], [400, "/externalId"]);
    assert.equal(receiver.requests.length, 0);
  });
});

test("a forced 503 is answered for the set number of attempts on that key, then the request lands", async () => {
  await withReceiver({ failures: { "crm:evt-1": 2 } }, async (receiver, base) => {
    assert.equal((await post(base)).status, 503);
    assert.equal((await post(base)).status, 503);
    assert.equal((await post(base)).status, 201);
    assert.equal((await post(base, { body: request({ externalId: "crm:evt-2" }) })).status, 201, "other keys are not affected");
    assert.equal(receiver.requests.length, 2);
  });
});

test("the forced 503 comes after the token check: a stranger cannot use up the failures", async () => {
  await withReceiver({ failures: { "crm:evt-1": 1 } }, async (_receiver, base) => {
    assert.equal((await post(base, { token: "wrong" })).status, 401);
    assert.equal((await post(base)).status, 503);
  });
});

test("only POST /api/requests is served", async () => {
  await withReceiver({}, async (_receiver, base) => {
    assert.equal((await post(base, { path: "/api/other" })).status, 404);
    const get = await post(base, { method: "GET" });
    assert.deepEqual([get.status, get.headers.get("allow")], [405, "POST"]);
  });
});

test("a body over 1 MB is refused with 400", async () => {
  await withReceiver({}, async (receiver, base) => {
    const huge = JSON.stringify(request({ details: "x".repeat(1024 * 1024) }));
    const result = await post(base, { body: huge, key: "crm:evt-1" });
    assert.deepEqual([result.status, result.body.errors[0].message], [400, "body is larger than 1048576 bytes"]);
    assert.equal(receiver.requests.length, 0);
    assert.equal((await post(base)).status, 201, "the receiver still answers afterwards");
  });
});

test("a body that keeps coming past 2 MB is cut off, not read to its end", async () => {
  await withReceiver({}, async (receiver, base) => {
    const total = 64 * 1024 * 1024;
    const headers = { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "idempotency-key": "crm:evt-1" };
    const sent = await streamBody(`${base}/api/requests`, { total, headers });
    assert.ok(sent.written < total, `the receiver read all ${sent.written} bytes`);
    assert.ok(sent.status === 400 || sent.status === null, `answered ${sent.status}`);
    assert.equal(receiver.requests.length, 0);
    assert.equal((await post(base)).status, 201, "the receiver still answers afterwards");
  });
});

test("tokenMatches compares in constant time whatever the lengths, and refuses a non-string", () => {
  assert.equal(tokenMatches("abc", "abc"), true);
  assert.equal(tokenMatches("abc", "abcd"), false);
  assert.equal(tokenMatches("", "abc"), false);
  assert.equal(tokenMatches(undefined, "abc"), false);
  assert.throws(() => createReceiver({}), /needs a token/);
});
