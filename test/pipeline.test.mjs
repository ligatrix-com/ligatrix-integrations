import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createPipeline } from "../src/pipeline.mjs";
import { loadSchemas } from "../src/schema.mjs";
import { CURRENT, PREVIOUS, T0, fakeClock, payload, scriptedFetch, signed, tempDir } from "../test-support/helpers.mjs";

const SOURCES = { crm: { secrets: [CURRENT] }, helpdesk: { secrets: [CURRENT] }, payments: { secrets: [CURRENT] }, forms: { secrets: [CURRENT] } };

async function makePipeline(steps = [201], options = {}) {
  const scripted = scriptedFetch(steps);
  const clock = fakeClock(T0 * 1000);
  const pipeline = createPipeline({
    storeDir: await tempDir(),
    sources: SOURCES,
    portal: { url: "http://portal.test", token: "intake-token" },
    retry: { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000, timeoutMs: 1000 },
    fetch: scripted.fetch,
    clock,
    random: () => 0.5,
    ...options,
  });
  return { pipeline, calls: scripted.calls, clock };
}

test("a signed webhook is delivered once; the same webhook again is dropped as a duplicate", async () => {
  const { pipeline, calls } = await makePipeline();
  const webhook = signed("crm");
  const first = await pipeline.handle(webhook);
  assert.deepEqual([first.result, first.externalId, first.requestId, first.type, first.source], ["delivered", "crm:evt-1001", "REQ-0001", "purchase", "crm"]);
  const again = await pipeline.handle(webhook);
  assert.deepEqual([again.result, again.requestId, again.state], ["duplicate", "REQ-0001", "delivered"]);
  assert.equal(calls.length, 1, "the duplicate never reached the portal");
  assert.equal((await pipeline.keys.get("crm:evt-1001")).state, "delivered");
});

test("a resent webhook with a fresh signature but the same event id is still a duplicate", async () => {
  const { pipeline, calls } = await makePipeline();
  await pipeline.handle(signed("helpdesk", { t: T0 - 60 }));
  const resent = await pipeline.handle(signed("helpdesk", { t: T0 }));
  assert.equal(resent.result, "duplicate");
  assert.equal(calls.length, 1);
});

test("ten copies arriving together are delivered exactly once", async () => {
  const { pipeline, calls } = await makePipeline();
  const webhook = signed("payments");
  const outcomes = await Promise.all(Array.from({ length: 10 }, () => pipeline.handle(webhook)));
  assert.equal(outcomes.filter((o) => o.result === "delivered").length, 1);
  assert.equal(outcomes.filter((o) => o.result === "duplicate").length, 9);
  assert.equal(calls.length, 1);
});

test("a bad signature goes to the dead-letter queue with the webhook kept, valid against its schema", async () => {
  const { pipeline, calls } = await makePipeline();
  const webhook = signed("forms", { secrets: ["not-the-configured-key"] });
  const outcome = await pipeline.handle(webhook);
  assert.deepEqual([outcome.result, outcome.stage, outcome.code, outcome.deadLetterId], ["dead-lettered", "verify", "mismatch", "DLQ-0001"]);
  assert.equal(calls.length, 0);
  const entry = await pipeline.deadLetters.get("DLQ-0001");
  assert.deepEqual([entry.status, entry.reason, entry.source, entry.attempts], ["open", "signature does not match", "forms", 0]);
  assert.deepEqual(entry.webhook, webhook);
  const { validate } = await loadSchemas();
  assert.deepEqual(validate("dead-letter", entry).errors, []);
});

test("a record that is not a webhook is dead-lettered without keeping it", async () => {
  const { pipeline } = await makePipeline();
  const outcome = await pipeline.handle({ source: "../etc", headers: {}, body: 7 });
  assert.deepEqual([outcome.result, outcome.stage, outcome.source], ["dead-lettered", "verify", "unknown"]);
  const entry = await pipeline.deadLetters.get(outcome.deadLetterId);
  assert.equal(entry.webhook, undefined);
  const { validate } = await loadSchemas();
  assert.deepEqual(validate("dead-letter", entry).errors, []);
});

test("a verified webhook the normaliser refuses is dead-lettered at normalise", async () => {
  const { pipeline } = await makePipeline();
  const data = payload("crm");
  data.data.deal.amount = "lots";
  const outcome = await pipeline.handle(signed("crm", { data }));
  assert.deepEqual([outcome.result, outcome.stage, outcome.code], ["dead-lettered", "normalise", "bad-payload"]);
});

test("an event type that is not used is ignored, and nothing is stored", async () => {
  const { pipeline, calls } = await makePipeline();
  const outcome = await pipeline.handle(signed("crm", { data: payload("crm", T0, { type: "contact.updated", data: {} }) }));
  assert.deepEqual([outcome.result, outcome.sourceEvent], ["ignored", "contact.updated"]);
  assert.equal(calls.length, 0);
  assert.deepEqual(await pipeline.keys.all(), {});
  assert.deepEqual(await pipeline.deadLetters.list(), []);
});

test("503 then 201: retried and delivered, with the waits taken on the clock", async () => {
  const { pipeline, calls, clock } = await makePipeline([503, 201]);
  const outcome = await pipeline.handle(signed("crm"));
  assert.deepEqual([outcome.result, outcome.attempts], ["delivered", 2]);
  assert.deepEqual(clock.sleeps, [75]);
  assert.equal(calls.length, 2);
});

test("a 400 from the portal is final: dead-lettered at deliver after one attempt, key released", async () => {
  const { pipeline, calls } = await makePipeline([{ status: 400, body: { errors: [{ path: "/title", message: "too short" }] } }]);
  const outcome = await pipeline.handle(signed("crm"));
  assert.deepEqual([outcome.result, outcome.stage, outcome.final, outcome.lastStatus], ["dead-lettered", "deliver", true, 400]);
  assert.equal(calls.length, 1);
  assert.equal(await pipeline.keys.get("crm:evt-1001"), undefined);
  const entry = await pipeline.deadLetters.get(outcome.deadLetterId);
  assert.deepEqual([entry.externalId, entry.lastStatus, entry.event.id], ["crm:evt-1001", 400, "crm:evt-1001"]);
  const { validate } = await loadSchemas();
  assert.deepEqual(validate("dead-letter", entry).errors, []);
});

test("retries exhausted: dead-lettered; replayed once the portal is back, it resolves", async () => {
  const steps = [503, 503, 503, 201];
  const { pipeline, calls } = await makePipeline(steps);
  const outcome = await pipeline.handle(signed("payments"));
  assert.deepEqual([outcome.result, outcome.attempts, outcome.final], ["dead-lettered", 3, false]);
  assert.match(outcome.reason, /gave up after 3 attempts/);

  const replayed = await pipeline.replay(outcome.deadLetterId);
  assert.deepEqual([replayed.result, replayed.resolved, replayed.summary], ["delivered", true, "delivered as REQ-0004"]);
  assert.equal(calls.length, 4);
  const entry = await pipeline.deadLetters.get(outcome.deadLetterId);
  assert.deepEqual([entry.status, entry.replays.map((r) => r.outcome)], ["resolved", ["delivered as REQ-0004"]]);
  assert.deepEqual(await pipeline.deadLetters.list(), []);
  assert.equal((await pipeline.replay(outcome.deadLetterId)).result, "already-resolved");
});

test("a replay that fails again keeps the entry open and records the attempt", async () => {
  const { pipeline } = await makePipeline([503]);
  const outcome = await pipeline.handle(signed("payments"));
  const replayed = await pipeline.replay(outcome.deadLetterId);
  assert.deepEqual([replayed.result, replayed.resolved], ["failed", false]);
  assert.match(replayed.summary, /^delivery failed again: gave up after 3 attempts/);
  const entry = await pipeline.deadLetters.get(outcome.deadLetterId);
  assert.deepEqual([entry.status, entry.replays.length], ["open", 1]);
});

test("a bad signature replayed with the same secrets is still refused; after the secret is fixed it is delivered", async () => {
  const webhook = signed("forms", { secrets: [PREVIOUS] });
  const storeDir = await tempDir();
  const { pipeline } = await makePipeline([201], { storeDir });
  const outcome = await pipeline.handle(webhook);
  const still = await pipeline.replay(outcome.deadLetterId);
  assert.deepEqual([still.result, still.summary], ["refused", "still refused: signature does not match"]);

  // The operator adds the key the sender was still using, and replays.
  const fixed = (await makePipeline([201], { storeDir, sources: { ...SOURCES, forms: { secrets: [CURRENT, PREVIOUS] } } })).pipeline;
  const replayed = await fixed.replay(outcome.deadLetterId);
  assert.deepEqual([replayed.result, replayed.resolved], ["delivered", true]);
});

test("a dead-lettered webhook is replayed against its own receivedAt, not today's clock", async () => {
  const webhook = signed("crm", { secrets: ["wrong-key-for-now-123"] });
  const storeDir = await tempDir();
  const { pipeline } = await makePipeline([201], { storeDir });
  const outcome = await pipeline.handle(webhook);
  const later = createPipeline({
    storeDir,
    sources: { crm: { secrets: ["wrong-key-for-now-123"] } },
    portal: { url: "http://portal.test", token: "t" },
    fetch: scriptedFetch([201]).fetch,
    clock: fakeClock((T0 + 90 * 86_400) * 1000), // three months on
  });
  const replayed = await later.replay(outcome.deadLetterId);
  assert.equal(replayed.result, "delivered");
});

test("the portal already holding a request counts as delivered, and is remembered", async () => {
  const { pipeline } = await makePipeline([{ status: 200, body: { id: "REQ-0042", status: "submitted", duplicate: true } }]);
  const outcome = await pipeline.handle(signed("crm"));
  assert.deepEqual([outcome.result, outcome.requestId, outcome.duplicateAtPortal], ["delivered", "REQ-0042", true]);
  const entry = await pipeline.keys.get("crm:evt-1001");
  assert.deepEqual([entry.state, entry.duplicateAtPortal], ["delivered", true]);
});

test("replaying an id that does not exist says so", async () => {
  const { pipeline } = await makePipeline();
  assert.deepEqual(await pipeline.replay("DLQ-0999"), { result: "missing", deadLetterId: "DLQ-0999" });
  assert.throws(() => createPipeline({}), /needs storeDir/);
});

test("an unsigned body over the cap is dead-lettered as its size and hash, not stored", async () => {
  const { pipeline } = await makePipeline([201], { deadLetterMaxBodyBytes: 1000 });
  const body = "x".repeat(5000);
  const outcome = await pipeline.handle({ source: "crm", receivedAt: new Date(T0 * 1000).toISOString(), headers: {}, body });
  assert.equal(outcome.result, "dead-lettered");
  const entry = await pipeline.deadLetters.get(outcome.deadLetterId);
  assert.equal(entry.webhook, undefined);
  assert.deepEqual(entry.bodyOmitted, { bytes: 5000, sha256: createHash("sha256").update(body).digest("hex") });
  const { validate } = await loadSchemas();
  assert.deepEqual(validate("dead-letter", entry).errors, []);
  const again = await pipeline.replay(outcome.deadLetterId);
  assert.equal(again.result, "refused");
  assert.match(again.reason, /too large to keep/);
});

test("a webhook whose stored JSON is exactly at the cap is kept whole, and one byte over is not", async () => {
  const { pipeline } = await makePipeline([201], { deadLetterMaxBodyBytes: 1000 });
  const shell = { source: "crm", receivedAt: new Date(T0 * 1000).toISOString(), headers: {}, body: "" };
  const room = 1000 - Buffer.byteLength(JSON.stringify(shell));
  const webhook = { ...shell, body: "y".repeat(room) };
  assert.equal(Buffer.byteLength(JSON.stringify(webhook)), 1000);
  const outcome = await pipeline.handle(webhook);
  const entry = await pipeline.deadLetters.get(outcome.deadLetterId);
  assert.deepEqual(entry.webhook, webhook);
  assert.equal(entry.bodyOmitted, undefined);
  const over = await pipeline.deadLetters.get((await pipeline.handle({ ...webhook, body: `${webhook.body}y` })).deadLetterId);
  assert.equal(over.webhook, undefined);
  assert.equal(over.bodyOmitted.bytes, room + 1);
});

test("the cap is on the stored JSON: a body of control characters under the byte cap is kept as its size and hash", async () => {
  const { pipeline } = await makePipeline([201], { deadLetterMaxBodyBytes: 1000 });
  const body = "\u0001".repeat(200);
  assert.equal(Buffer.byteLength(body), 200);
  const outcome = await pipeline.handle({ source: "crm", receivedAt: new Date(T0 * 1000).toISOString(), headers: {}, body });
  const entry = await pipeline.deadLetters.get(outcome.deadLetterId);
  assert.equal(entry.webhook, undefined);
  assert.deepEqual(entry.bodyOmitted, { bytes: 200, sha256: createHash("sha256").update(body).digest("hex") });
});

test("the cap is on the stored JSON: multi-byte text is measured as written, and lone surrogates (six bytes each) are not kept", async () => {
  const { pipeline } = await makePipeline([201], { deadLetterMaxBodyBytes: 1000 });
  const at = new Date(T0 * 1000).toISOString();
  const kept = await pipeline.handle({ source: "crm", receivedAt: at, headers: {}, body: "\u{1F600}".repeat(100) });
  assert.equal((await pipeline.deadLetters.get(kept.deadLetterId)).bodyOmitted, undefined);
  const surrogates = "\ud800".repeat(200);
  assert.equal(Buffer.byteLength(surrogates), 600);
  const dropped = await pipeline.handle({ source: "crm", receivedAt: at, headers: {}, body: surrogates });
  const entry = await pipeline.deadLetters.get(dropped.deadLetterId);
  assert.equal(entry.webhook, undefined);
  assert.equal(entry.bodyOmitted.bytes, 600);
});

test("at the cap, the file stays within entries times the cap plus a fixed overhead per entry", async () => {
  const cap = 4096;
  const { pipeline } = await makePipeline([201], { deadLetterMaxBodyBytes: cap, deadLetterMaxEntries: 20 });
  const at = new Date(T0 * 1000).toISOString();
  for (let n = 0; n < 40; n += 1) {
    // control characters: half the cap in raw bytes, six times that once written
    await pipeline.handle({ source: "crm", receivedAt: at, headers: {}, body: "\u0001".repeat(cap / 2) });
  }
  const text = await readFile(pipeline.deadLetters.file.path, "utf8");
  assert.equal(JSON.parse(text).entries.length, 20);
  assert.ok(Buffer.byteLength(text) <= 20 * (cap + 1024) + 1024, `file is ${Buffer.byteLength(text)} bytes`);
});

test("a webhook of many short headers just under the cap is kept, and the file still holds no more than entries times the cap", async () => {
  const cap = 4096;
  const { pipeline } = await makePipeline([201], { deadLetterMaxBodyBytes: cap, deadLetterMaxEntries: 20 });
  const at = new Date(T0 * 1000).toISOString();
  const headers = {};
  for (let n = 0; Buffer.byteLength(JSON.stringify({ source: "crm", receivedAt: at, headers, body: "x" })) < cap - 16; n += 1) headers[`x-h${n}`] = "1";
  const webhook = { source: "crm", receivedAt: at, headers, body: "x" };
  assert.ok(Object.keys(headers).length > 200);
  for (let n = 0; n < 40; n += 1) {
    const result = await pipeline.handle(structuredClone(webhook));
    assert.equal((await pipeline.deadLetters.get(result.deadLetterId)).bodyOmitted, undefined, "kept whole");
  }
  const bytes = Buffer.byteLength(await readFile(pipeline.deadLetters.file.path, "utf8"));
  assert.ok(bytes <= 20 * (cap + 1024) + 1024, `file is ${bytes} bytes`);
});

test("a signed webhook with a very long value is refused with a short reason, so no entry grows with the input", async () => {
  const { pipeline } = await makePipeline([201]);
  const long = `1${",000".repeat(250_000)}`;
  const forms = payload("forms");
  const refused = await pipeline.handle(signed("forms", { data: { ...forms, answers: { ...forms.answers, amount: long } } }));
  assert.equal(refused.result, "dead-lettered");
  const crm = payload("crm");
  const tooLarge = await pipeline.handle(signed("crm", { data: { ...crm, data: { ...crm.data, deal: { ...crm.data.deal, amount: "9".repeat(1_000_000) } } } }));
  assert.equal(tooLarge.result, "dead-lettered");
  for (const id of [refused.deadLetterId, tooLarge.deadLetterId]) {
    const entry = await pipeline.deadLetters.get(id);
    assert.ok([...entry.reason].length <= 500, `reason is ${entry.reason.length} characters`);
    assert.ok(Buffer.byteLength(JSON.stringify(entry)) <= 64 * 1024 + 2048, "the entry stays within the cap");
  }
});

test("a recorded webhook's receivedAt is kept only when it is a short date, so it cannot grow an entry", async () => {
  const { pipeline } = await makePipeline([201]);
  for (const receivedAt of [`2026-11-24T09:00:00.${"1".repeat(1_000_000)}Z`, "x".repeat(1_000_000)]) {
    const result = await pipeline.handle({ source: "crm", receivedAt, headers: {}, body: "{}" });
    assert.equal(result.result, "dead-lettered");
    const entry = await pipeline.deadLetters.get(result.deadLetterId);
    assert.ok(entry.receivedAt.length <= 35, `receivedAt is ${entry.receivedAt.length} characters`);
  }
});

test("a delivery failure keeps at most 500 characters of the portal's answer in its reason", async () => {
  const errors = Array.from({ length: 5 }, (_, n) => ({ path: `/f${n}`, message: "y".repeat(100_000) }));
  const { pipeline } = await makePipeline([{ status: 422, body: { errors } }]);
  const result = await pipeline.handle(signed("crm"));
  assert.equal(result.result, "dead-lettered");
  const entry = await pipeline.deadLetters.get(result.deadLetterId);
  assert.ok([...entry.reason].length <= 500, `reason is ${entry.reason.length} characters`);
});

test("the forms schema refuses an amount longer than 24 characters before it is read", async () => {
  const { pipeline } = await makePipeline([201]);
  const forms = payload("forms");
  const result = await pipeline.handle(signed("forms", { data: { ...forms, answers: { ...forms.answers, amount: `1${",000".repeat(6)}` } } }));
  assert.equal(result.code, "bad-payload");
});

test("the largest entry the queue can hold is under 100 KiB as written: a webhook at the cap and ten replays of control characters", async () => {
  const { pipeline } = await makePipeline([201]);
  const at = new Date(T0 * 1000).toISOString();
  const shell = Buffer.byteLength(JSON.stringify({ source: "crm", receivedAt: at, headers: {}, body: "" }));
  const result = await pipeline.handle({ source: "crm", receivedAt: at, headers: {}, body: "\u0001".repeat(Math.floor((64 * 1024 - shell) / 6)) });
  assert.equal((await pipeline.deadLetters.get(result.deadLetterId)).bodyOmitted, undefined, "the webhook is kept whole");
  for (let n = 0; n < 12; n += 1) await pipeline.deadLetters.recordReplay(result.deadLetterId, { outcome: "\u0001".repeat(10_000) });
  const entry = await pipeline.deadLetters.get(result.deadLetterId);
  const bytes = Buffer.byteLength(JSON.stringify(entry));
  assert.ok(bytes <= 100 * 1024, `the entry is ${bytes} bytes`);
});

test("a failed delivery whose event is too large to keep is refused on replay, never sent half", async () => {
  const { pipeline, calls } = await makePipeline([503]);
  const { id } = await pipeline.deadLetters.add({ stage: "deliver", reason: "portal answered 503", source: "crm", receivedAt: "2026-11-24T09:00:00Z", failedAt: "2026-11-24T09:00:01Z", attempts: 3, event: { id: "crm:evt-1", note: "\u0001".repeat(20_000) } });
  const before = calls.length;
  const again = await pipeline.replay(id);
  assert.equal(again.result, "refused");
  assert.match(again.reason, /event was too large to keep/);
  assert.equal(calls.length, before, "nothing was sent to the portal");
});

test("a signed webhook whose date carries a long fraction is refused before it reaches the request", async () => {
  const { pipeline } = await makePipeline([503]);
  const forms = payload("forms");
  const result = await pipeline.handle(signed("forms", { data: { ...forms, submittedAt: `2026-11-24T09:00:00.${"1".repeat(1_000_000)}Z` } }));
  assert.equal(result.result, "dead-lettered");
  assert.notEqual(result.stage, "deliver");
  const entry = await pipeline.deadLetters.get(result.deadLetterId);
  assert.ok(Buffer.byteLength(JSON.stringify(entry)) <= 68 * 1024, "the entry stays small");
});

test("the dead-letter queue keeps at most its cap, dropping resolved entries first and counting what it drops", async () => {
  const { pipeline } = await makePipeline([201], { deadLetterMaxEntries: 3 });
  const flood = (n) => pipeline.handle({ source: "crm", receivedAt: new Date(T0 * 1000).toISOString(), headers: {}, body: `junk ${n}` });
  for (let n = 1; n <= 3; n += 1) await flood(n);
  await pipeline.deadLetters.recordReplay("DLQ-0002", { outcome: "ignored", resolved: true });
  await flood(4);
  assert.deepEqual((await pipeline.deadLetters.list({ all: true })).map((e) => e.id), ["DLQ-0001", "DLQ-0003", "DLQ-0004"]);
  await flood(5);
  assert.deepEqual((await pipeline.deadLetters.list({ all: true })).map((e) => e.id), ["DLQ-0003", "DLQ-0004", "DLQ-0005"]);
  const file = JSON.parse(await readFile(join(pipeline.deadLetters.file.path), "utf8"));
  assert.equal(file.dropped, 2);
});
