import { test } from "node:test";
import assert from "node:assert/strict";
import { checkWindow, decodeBase64, decodeHex, FAILURE, hmac, lowerHeaders, safeEqual } from "../src/signatures.mjs";
import { SOURCES } from "../src/sources/index.mjs";
import { CURRENT, PREVIOUS, T0, iso, payload, signed } from "../test-support/helpers.mjs";

const TOLERANCE = 300;
const verifyAt = (webhook, { secrets = [CURRENT], now = T0 * 1000, toleranceSeconds = TOLERANCE } = {}) =>
  SOURCES[webhook.source].scheme.verify({ headers: webhook.headers, body: webhook.body, secrets, now, toleranceSeconds });

/** Change one digit inside the body, keeping it valid JSON. */
const tamper = (body) => body.replace(/[0-9]/, (d) => (d === "9" ? "8" : String(Number(d) + 1)));

// The same replay-window and integrity cases, for every source and its scheme.
for (const source of Object.keys(SOURCES)) {
  const scheme = SOURCES[source].scheme.name;

  test(`${source} (${scheme}): a fresh signature is accepted, with the key and the signed time`, () => {
    const result = verifyAt(signed(source));
    assert.deepEqual(result, { ok: true, keyIndex: 0, signedAt: iso(T0) });
  });

  test(`${source} (${scheme}): too old is refused, the edge of the window is not`, () => {
    const old = signed(source, { t: T0 - TOLERANCE });
    assert.equal(verifyAt(old).ok, true);
    const older = signed(source, { t: T0 - TOLERANCE - 1 });
    const result = verifyAt(older);
    assert.equal(result.code, FAILURE.TOO_OLD);
    assert.match(result.reason, /signed 301 s ago, more than the 300 s allowed/);
  });

  test(`${source} (${scheme}): a signature from the future is refused`, () => {
    assert.equal(verifyAt(signed(source, { t: T0 + TOLERANCE })).ok, true);
    const result = verifyAt(signed(source, { t: T0 + 3600 }));
    assert.equal(result.code, FAILURE.FROM_FUTURE);
    assert.match(result.reason, /3600 s in the future/);
  });

  test(`${source} (${scheme}): a tampered body is refused`, () => {
    const webhook = signed(source);
    const changed = tamper(webhook.body);
    assert.notEqual(changed, webhook.body);
    const result = verifyAt({ ...webhook, body: changed });
    assert.deepEqual(result, { ok: false, code: FAILURE.MISMATCH, reason: "signature does not match" });
  });

  test(`${source} (${scheme}): a signature made with the wrong secret is refused`, () => {
    const result = verifyAt(signed(source, { secrets: ["someone-else-entirely-1"] }));
    assert.equal(result.code, FAILURE.MISMATCH);
  });

  test(`${source} (${scheme}): rotation accepts the previous key as key 1, until it is removed`, () => {
    const webhook = signed(source, { secrets: [PREVIOUS] });
    assert.deepEqual(verifyAt(webhook, { secrets: [CURRENT, PREVIOUS] }), { ok: true, keyIndex: 1, signedAt: iso(T0) });
    assert.equal(verifyAt(webhook, { secrets: [CURRENT] }).code, FAILURE.MISMATCH);
  });

  test(`${source} (${scheme}): a missing signature header is refused`, () => {
    const webhook = signed(source);
    const headers = Object.fromEntries(Object.entries(webhook.headers).filter(([name]) => name === "content-type"));
    assert.equal(verifyAt({ ...webhook, headers }).code, FAILURE.MISSING_HEADER);
  });

  test(`${source} (${scheme}): with no secret configured, nothing is accepted`, () => {
    assert.equal(verifyAt(signed(source), { secrets: [] }).code, FAILURE.NO_SECRET);
    assert.equal(verifyAt(signed(source), { secrets: [""] }).code, FAILURE.NO_SECRET);
  });

  test(`${source} (${scheme}): header names are matched in any case, and a Buffer body verifies like a string`, () => {
    const webhook = signed(source);
    const upper = Object.fromEntries(Object.entries(webhook.headers).map(([k, v]) => [k.toUpperCase(), v]));
    assert.equal(verifyAt({ ...webhook, headers: upper }).ok, true);
    assert.equal(verifyAt({ ...webhook, body: Buffer.from(webhook.body) }).ok, true);
  });

  test(`${source} (${scheme}): the window can be set per source`, () => {
    const webhook = signed(source, { t: T0 - 600 });
    assert.equal(verifyAt(webhook).code, FAILURE.TOO_OLD);
    assert.equal(verifyAt(webhook, { toleranceSeconds: 900 }).ok, true);
  });
}

test("crm: several v1 signatures are accepted if any matches, and unknown versions are skipped", () => {
  const webhook = signed("crm", { secrets: ["unknown-key-000000", CURRENT] });
  assert.match(webhook.headers["crm-signature"], /^t=\d+,v1=[0-9a-f]{64},v1=[0-9a-f]{64}$/);
  assert.equal(verifyAt(webhook).ok, true);
  const v0 = { ...webhook, headers: { "crm-signature": `${webhook.headers["crm-signature"]},v0=abc` } };
  assert.equal(verifyAt(v0).ok, true);
});

test("crm: a malformed header is refused before any digest is computed", () => {
  const webhook = signed("crm");
  for (const value of ["garbage", "t=,v1=ab", "t=12x,v1=ab", "v1=abcd", `t=${T0}`, `t=${T0},v1=xyz`, `t=${T0},v1=abc`, `t=${T0},t=${T0},v1=ab`]) {
    assert.equal(verifyAt({ ...webhook, headers: { "crm-signature": value } }).code, FAILURE.MALFORMED_HEADER, value);
  }
});

test("helpdesk: the replay window reads sentAt from the signed body", () => {
  const body = JSON.stringify(payload("helpdesk", T0, { sentAt: iso(T0 - 3600) }));
  const result = verifyAt(signed("helpdesk", { body }));
  assert.equal(result.code, FAILURE.TOO_OLD);
});

test("helpdesk: a signed body with no usable sentAt is refused, and only after the signature matched", () => {
  for (const sentAt of [undefined, "yesterday", "2026-11-24", 1795510020]) {
    const body = JSON.stringify(payload("helpdesk", T0, { sentAt }));
    assert.equal(verifyAt(signed("helpdesk", { body })).code, FAILURE.NO_TIMESTAMP, String(sentAt));
  }
  assert.equal(verifyAt(signed("helpdesk", { body: "not json" })).code, FAILURE.NO_TIMESTAMP);
  const forged = { ...signed("helpdesk", { body: "not json" }), body: "also not json" };
  assert.equal(verifyAt(forged).code, FAILURE.MISMATCH);
});

test("helpdesk: the header must be sha256=<hex>", () => {
  const webhook = signed("helpdesk");
  const hex = webhook.headers["x-helpdesk-signature"].slice(7);
  for (const value of [hex, `sha1=${hex}`, "sha256=", `sha256=${hex}0`, `sha256=${hex.slice(2)}zz`]) {
    assert.equal(verifyAt({ ...webhook, headers: { "x-helpdesk-signature": value } }).code, FAILURE.MALFORMED_HEADER, value);
  }
  assert.equal(verifyAt({ ...webhook, headers: { "x-helpdesk-signature": `sha256=${hex.toUpperCase()}` } }).ok, true);
});

test("forms: the timestamp header must be Unix seconds and the signature base64", () => {
  const webhook = signed("forms");
  const bad = (headers) => verifyAt({ ...webhook, headers: { ...webhook.headers, ...headers } }).code;
  assert.equal(bad({ "x-forms-timestamp": "2026-11-24T12:00:00Z" }), FAILURE.MALFORMED_HEADER);
  assert.equal(bad({ "x-forms-signature": "not base64!" }), FAILURE.MALFORMED_HEADER);
  assert.equal(bad({ "x-forms-timestamp": String(T0 + 1) }), FAILURE.MISMATCH, "the timestamp is part of what is signed");
});

test("payments: the sender signs with every key it holds, and either key verifies", () => {
  const webhook = signed("payments", { secrets: [CURRENT, PREVIOUS] });
  assert.match(webhook.headers["webhook-signature"], /^v1,[A-Za-z0-9+/]+=* v1,[A-Za-z0-9+/]+=*$/);
  assert.deepEqual(verifyAt(webhook, { secrets: [CURRENT] }).keyIndex, 0);
  assert.deepEqual(verifyAt(webhook, { secrets: [PREVIOUS] }).keyIndex, 0);
  assert.deepEqual(verifyAt(webhook, { secrets: ["new-key-not-yet-sent", PREVIOUS] }).keyIndex, 1);
});

test("payments: the message id and the timestamp are both signed", () => {
  const webhook = signed("payments");
  assert.equal(verifyAt({ ...webhook, headers: { ...webhook.headers, "webhook-id": "msg-2" } }).code, FAILURE.MISMATCH);
  assert.equal(verifyAt({ ...webhook, headers: { ...webhook.headers, "webhook-timestamp": String(T0 - 1) } }).code, FAILURE.MISMATCH);
});

test("payments: malformed entries are refused, unknown versions skipped", () => {
  const webhook = signed("payments");
  const sig = webhook.headers["webhook-signature"];
  const code = (value, extra = {}) => verifyAt({ ...webhook, headers: { ...webhook.headers, "webhook-signature": value, ...extra } }).code;
  assert.equal(code(`v2,abc ${sig}`), undefined, "an unknown version beside a good v1 still verifies");
  assert.equal(code("v2,abcd"), FAILURE.MALFORMED_HEADER);
  assert.equal(code("nocomma"), FAILURE.MALFORMED_HEADER);
  assert.equal(code("v1,***"), FAILURE.MALFORMED_HEADER);
  assert.equal(code(sig, { "webhook-id": "has space" }), FAILURE.MALFORMED_HEADER);
  assert.equal(code(sig, { "webhook-timestamp": "-5" }), FAILURE.MALFORMED_HEADER);
});

test("safeEqual is false for different lengths and empty buffers, without throwing", () => {
  assert.equal(safeEqual(Buffer.from("abc"), Buffer.from("abc")), true);
  assert.equal(safeEqual(Buffer.from("abc"), Buffer.from("abcd")), false);
  assert.equal(safeEqual(Buffer.alloc(0), Buffer.alloc(0)), false);
  assert.equal(safeEqual("abc", Buffer.from("abc")), false);
});

test("strict decoding: hex must be whole bytes, base64 must be canonical and padded", () => {
  assert.deepEqual(decodeHex("0aFF"), Buffer.from([10, 255]));
  for (const bad of ["", "abc", "zz", "0x0a", " 0a"]) assert.equal(decodeHex(bad), null, bad);
  assert.deepEqual(decodeBase64("AQI="), Buffer.from([1, 2]));
  for (const bad of ["", "AQI", "AQ=I", "A-_=", "AQI= "]) assert.equal(decodeBase64(bad), null, bad);
});

test("checkWindow measures both directions from now", () => {
  const now = T0 * 1000;
  assert.equal(checkWindow(T0, now, 10), null);
  assert.equal(checkWindow(T0 - 10, now, 10), null);
  assert.equal(checkWindow(T0 - 11, now, 10).code, FAILURE.TOO_OLD);
  assert.equal(checkWindow(T0 + 11, now, 10).code, FAILURE.FROM_FUTURE);
});

test("hmac matches a known SHA-256 test vector (RFC 4231, case 2)", () => {
  const digest = hmac("sha256", "Jefe", "what do ya want for nothing?").toString("hex");
  assert.equal(digest, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
});

test("lowerHeaders lower-cases names and joins repeated values", () => {
  assert.deepEqual(lowerHeaders({ "X-A": "1", "x-b": ["2", "3"], "x-c": undefined }), { "x-a": "1", "x-b": "2, 3" });
});
