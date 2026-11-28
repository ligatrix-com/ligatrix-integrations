import { test } from "node:test";
import assert from "node:assert/strict";
import { clip, details, email, idPart, NormaliseError, title, toCents } from "../src/normalise.mjs";
import { receive } from "../src/receive.mjs";
import { loadSchemas } from "../src/schema.mjs";
import { SOURCES } from "../src/sources/index.mjs";
import { CURRENT, T0, iso, payload, signed } from "../test-support/helpers.mjs";

const at = { secrets: [CURRENT], now: T0 * 1000 };
const receiveOne = (source, options = {}) => receive(signed(source, options), at);

test("every source's sample becomes a valid event, with the request the portal expects", async () => {
  const { validate } = await loadSchemas();
  const expected = {
    crm: { externalId: "crm:evt-1001", type: "purchase", amountCents: 120050, currency: "USD", title: "Order to fulfil for won deal D-1: Shelving for bay 4" },
    helpdesk: { externalId: "helpdesk:hd-2001", type: "support", title: "Ticket 7: Order arrived late" },
    payments: { externalId: "payments:pevt-3001", type: "refund", amountCents: 4999, currency: "USD", title: "Refund requested on order SO-1 (rf-1)" },
    forms: { externalId: "forms:sub-4001", type: "purchase", amountCents: 124050, currency: "USD", title: "Forty rolls of stretch wrap" },
  };
  for (const source of Object.keys(SOURCES)) {
    const result = await receiveOne(source);
    assert.equal(result.status, "event", source);
    const { event } = result;
    assert.equal(validate("event", event).ok, true);
    assert.equal(validate("intake-request", event.request).ok, true);
    assert.equal(event.id, event.request.externalId);
    assert.equal(event.request.source, source);
    assert.deepEqual({ ...event.signature, signedAt: undefined }, { scheme: SOURCES[source].scheme.name, keyIndex: 0, signedAt: undefined });
    for (const [key, value] of Object.entries(expected[source])) assert.equal(event.request[key], value, `${source} ${key}`);
  }
});

test("crm: an access request becomes an access request with the contact as requester", async () => {
  const data = payload("crm", T0, {
    type: "contact.access_requested",
    data: { contact: { id: "C-9", role: "Purchasing lead", email: "buyer@corvane.example", account: "account C-0007" }, access: "the ordering portal" },
  });
  const { event } = await receiveOne("crm", { data });
  assert.equal(event.request.type, "access");
  assert.equal(event.request.title, "Access to the ordering portal for Purchasing lead, account C-0007");
  assert.deepEqual(event.request.requester, { role: "Purchasing lead", email: "buyer@corvane.example" });
  assert.equal(event.request.amountCents, undefined);
  assert.equal(event.request.occurredAt, iso(T0 - 5));
});

test("helpdesk: a ticket filed as a refund becomes a refund request with its amount", async () => {
  const base = payload("helpdesk");
  const data = { ...base, ticket: { ...base.ticket, category: "refund", refundCents: 2500 } };
  const { event } = await receiveOne("helpdesk", { data });
  assert.deepEqual([event.request.type, event.request.amountCents, event.request.currency], ["refund", 2500, "USD"]);
});

test("payments: a dispute becomes a support request; the currency is upper-cased", async () => {
  const data = payload("payments", T0, { type: "dispute.opened" });
  const { event } = await receiveOne("payments", { data });
  assert.deepEqual([event.request.type, event.request.currency], ["support", "USD"]);
  assert.match(event.request.title, /^Payment disputed on order SO-1/);
});

test("forms: each known form becomes its type; an unknown form is ignored", async () => {
  for (const [formId, type] of [["access-request", "access"], ["change-request", "change"], ["support-request", "support"], ["refund-request", "refund"]]) {
    const data = payload("forms", T0, { formId });
    assert.equal((await receiveOne("forms", { data })).event.request.type, type);
  }
  const unknown = await receiveOne("forms", { data: payload("forms", T0, { formId: "lunch-order" }) });
  assert.deepEqual(unknown, { status: "ignored", source: "forms", sourceEvent: "form.lunch-order", reason: "form lunch-order is not used" });
  const tricky = await receiveOne("forms", { data: payload("forms", T0, { formId: "toString" }) });
  assert.equal(tricky.status, "ignored");
});

test("an event type that is not used is verified, then ignored, not refused", async () => {
  for (const [source, data] of [
    ["crm", payload("crm", T0, { type: "contact.updated", data: {} })],
    ["helpdesk", { id: "hd-1", event: "ticket.closed", sentAt: iso(T0) }],
    ["payments", payload("payments", T0, { type: "payout.paid", data: {} })],
  ]) {
    const result = await receiveOne(source, { data });
    assert.equal(result.status, "ignored", source);
  }
});

test("an id outside the source's alphabet is refused by its payload schema", async () => {
  const result = await receiveOne("helpdesk", { data: payload("helpdesk", T0, { id: "hd/2001 #A" }) });
  assert.deepEqual([result.code, result.errors[0].path], ["bad-payload", "/id"]);
});

test("a verified body that is not JSON, or not the source's shape, is refused at the normaliser", async () => {
  const notJson = await receiveOne("crm", { body: "{oops" });
  assert.deepEqual([notJson.status, notJson.stage, notJson.code], ["refused", "normalise", "not-json"]);
  const data = payload("crm");
  delete data.data.owner;
  data.data.deal.amount = "12.345";
  const bad = await receiveOne("crm", { data });
  assert.deepEqual([bad.stage, bad.code], ["normalise", "bad-payload"]);
  assert.deepEqual(bad.errors.map((e) => e.path).sort(), ["/data/deal/amount", "/data/owner"]);
});

test("a signature failure is refused before the body is parsed", async () => {
  const webhook = signed("crm", { body: "{oops" });
  const result = await receive(webhook, { ...at, secrets: ["another-secret-xyz"] });
  assert.deepEqual([result.stage, result.code], ["verify", "mismatch"]);
});

test("an unknown source and a malformed webhook record are refused at verify", async () => {
  const unknown = await receive({ ...signed("crm"), source: "mailer" }, at);
  assert.deepEqual([unknown.stage, unknown.code], ["verify", "unknown-source"]);
  const broken = await receive({ source: "crm", headers: {}, body: 42 }, at);
  assert.deepEqual([broken.stage, broken.code], ["verify", "bad-webhook"]);
  assert.deepEqual(broken.errors.map((e) => e.path).sort(), ["/body", "/receivedAt"]);
});

test("a long subject and long details are made to fit the portal's limits; a bad email is dropped", async () => {
  const { validate } = await loadSchemas();
  const base = payload("helpdesk");
  const data = {
    ...base,
    ticket: { ...base.ticket, subject: "Pallet ".repeat(60), description: "x".repeat(5000), requester: { role: "Store manager", email: "not-an-email" } },
  };
  const { event } = await receiveOne("helpdesk", { data });
  assert.equal([...event.request.title].length, 140);
  assert.ok(event.request.title.endsWith("…"));
  assert.equal(event.request.details.length, 4000);
  assert.deepEqual(event.request.requester, { role: "Store manager" });
  assert.equal(validate("intake-request", event.request).ok, true);
});

test("toCents does string arithmetic: no floating-point error, ever", () => {
  assert.equal(toCents("0"), 0);
  assert.equal(toCents("0.5"), 50);
  assert.equal(toCents("0.07"), 7);
  assert.equal(toCents("12.05"), 1205);
  assert.equal(toCents("1,240.50"), 124050);
  assert.equal(toCents(" 18450.00 "), 1845000);
  assert.equal(toCents("1000000000.00"), 100000000000);
  // 0.1 + 0.2 style traps: every cent value from 0.00 to 9.99 round-trips exactly
  for (let cents = 0; cents < 1000; cents++) {
    const text = `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
    assert.equal(toCents(text), cents, text);
  }
  for (const bad of ["", "1.234", "-1", "1e3", "12.", ".5", "abc", "1000000000.01"]) assert.throws(() => toCents(bad), NormaliseError, bad);
});

test("title, details, idPart and email keep within the contract", () => {
  assert.equal(title("  Pallet\n  damaged  "), "Pallet damaged");
  assert.throws(() => title(" a "), /shorter than 3/);
  assert.equal(clip("📦📦📦📦", 3), "📦📦…");
  assert.equal(details("   "), undefined);
  assert.equal(details(undefined), undefined);
  assert.equal(idPart("a:b/c d"), "a-b-c-d");
  assert.equal(idPart("x".repeat(200)).length, 128);
  assert.throws(() => idPart(""), /empty id/);
  assert.equal(email("a@b.co"), "a@b.co");
  assert.equal(email("a@b"), undefined);
  assert.equal(email(`${"a".repeat(250)}@b.co`), undefined);
});

test("whatever id a source sends, the externalId matches the contract's pattern", async () => {
  const { validate } = await loadSchemas();
  const alphabet = "aZ09._-/: #é📦%";
  for (let i = 0; i < 300; i++) {
    let raw = "";
    const length = 1 + ((i * 7) % 150);
    for (let j = 0; j < length; j++) raw += alphabet[(i * 31 + j * 17) % alphabet.length];
    const externalId = `crm:${idPart(raw)}`;
    assert.equal(validate("intake-request", { externalId, source: "crm", type: "support", title: "abc", requester: { role: "Buyer" }, occurredAt: iso(T0) }).ok, true, raw);
  }
});

test("toCents quotes at most 32 characters of an amount it refuses", () => {
  for (const text of ["1".repeat(100_000), `x${"9".repeat(100_000)}`]) {
    assert.throws(() => toCents(text), (error) => error instanceof NormaliseError && error.message.length < 120);
  }
});

