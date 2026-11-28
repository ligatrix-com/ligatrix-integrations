import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDateTime, loadSchemas, SchemaRegistry, SCHEMA_DIR, SCHEMA_FILES } from "../src/schema.mjs";
import { tempDir } from "../test-support/helpers.mjs";

// The portal carries the same file; both must stay byte-identical to the
// contract's master copy, whose SHA-256 this is.
const INTAKE_SHA256 = "39f4b0144e7668041b674639da7ad716ff4c45390a6048b560933b734c031722";

const valid = () => ({
  externalId: "crm:evt-1",
  source: "crm",
  type: "purchase",
  title: "Racking for bay 4",
  details: "Demo.",
  requester: { role: "Account manager", email: "sales@corvane.example" },
  amountCents: 120050,
  currency: "USD",
  occurredAt: "2026-11-24T12:00:00Z",
});

const paths = (result) => result.errors.map((e) => e.path).sort();

test("the intake request schema is the contract's copy, byte for byte", async () => {
  const bytes = await readFile(join(SCHEMA_DIR, "intake-request.schema.json"));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), INTAKE_SHA256);
});

test("every published schema loads, and its $id ends with its own path", async () => {
  const { ids } = await loadSchemas();
  assert.deepEqual(Object.keys(ids).sort(), Object.keys(SCHEMA_FILES).sort());
  for (const [name, file] of Object.entries(SCHEMA_FILES)) {
    if (name === "intake-request") assert.equal(ids[name], "https://github.com/ligatrix-com/ligatrix-portal/schemas/intake-request.schema.json");
    else assert.equal(ids[name], `https://github.com/ligatrix-com/ligatrix-integrations/schemas/${file}`);
  }
});

test("a schema file that no name points at is refused, so none is published unchecked", async () => {
  const dir = join(await tempDir(), "schemas");
  await cp(SCHEMA_DIR, dir, { recursive: true });
  await writeFile(join(dir, "sources", "stray.schema.json"), "{}\n");
  await assert.rejects(loadSchemas(dir), /sources\/stray\.schema\.json/);
});

test("a complete intake request is valid, and so is the smallest one", async () => {
  const { validate } = await loadSchemas();
  assert.deepEqual(validate("intake-request", valid()), { ok: true, errors: [] });
  const { details, amountCents, currency, ...minimal } = valid();
  minimal.requester = { role: "Buyer" };
  assert.equal(validate("intake-request", minimal).ok, true);
});

test("each required field is named by its JSON Pointer when missing", async () => {
  const { validate } = await loadSchemas();
  const result = validate("intake-request", { requester: {} });
  assert.deepEqual(paths(result), ["/externalId", "/occurredAt", "/requester/role", "/source", "/title", "/type"]);
});

test("externalId must be <source>:<id> in the allowed alphabet", async () => {
  const { validate } = await loadSchemas();
  for (const id of ["crm", "crm:", "CRM:x", "c:x", "crm:has space", "crm:a/b", `crm:${"x".repeat(129)}`]) {
    assert.deepEqual(paths(validate("intake-request", { ...valid(), externalId: id })), ["/externalId"], id);
  }
  assert.equal(validate("intake-request", { ...valid(), externalId: `crm:${"x".repeat(128)}` }).ok, true);
});

test("title length counts characters, not bytes: 3 to 140", async () => {
  const { validate } = await loadSchemas();
  assert.equal(validate("intake-request", { ...valid(), title: "é".repeat(140) }).ok, true);
  assert.equal(validate("intake-request", { ...valid(), title: "📦".repeat(140) }).ok, true);
  assert.deepEqual(paths(validate("intake-request", { ...valid(), title: "📦".repeat(141) })), ["/title"]);
  assert.deepEqual(paths(validate("intake-request", { ...valid(), title: "ab" })), ["/title"]);
  assert.deepEqual(paths(validate("intake-request", { ...valid(), details: "x".repeat(4001) })), ["/details"]);
});

test("the type is one of the five request kinds", async () => {
  const { validate } = await loadSchemas();
  for (const type of ["purchase", "refund", "access", "support", "change"]) assert.equal(validate("intake-request", { ...valid(), type }).ok, true);
  const result = validate("intake-request", { ...valid(), type: "invoice" });
  assert.match(result.errors[0].message, /must be one of "purchase"/);
});

test("money is integer cents within bounds, with a three-letter currency", async () => {
  const { validate } = await loadSchemas();
  assert.deepEqual(paths(validate("intake-request", { ...valid(), amountCents: 12.5 })), ["/amountCents"]);
  assert.deepEqual(paths(validate("intake-request", { ...valid(), amountCents: -1 })), ["/amountCents"]);
  assert.deepEqual(paths(validate("intake-request", { ...valid(), amountCents: 100000000001 })), ["/amountCents"]);
  assert.deepEqual(paths(validate("intake-request", { ...valid(), amountCents: "100" })), ["/amountCents"]);
  assert.deepEqual(paths(validate("intake-request", { ...valid(), currency: "usd" })), ["/currency"]);
  assert.equal(validate("intake-request", { ...valid(), amountCents: 100000000000 }).ok, true);
});

test("extra properties are refused at every level", async () => {
  const { validate } = await loadSchemas();
  const result = validate("intake-request", { ...valid(), priority: "high", requester: { role: "Buyer", name: "x" } });
  assert.deepEqual(paths(result), ["/priority", "/requester/name"]);
  assert.match(result.errors[0].message, /not an allowed property/);
});

test("the requester email follows the contract's pattern", async () => {
  const { validate } = await loadSchemas();
  for (const email of ["a@b", "a b@c.d", "@c.d", "a@@c.d"]) {
    assert.deepEqual(paths(validate("intake-request", { ...valid(), requester: { role: "Buyer", email } })), ["/requester/email"], email);
  }
});

test("isDateTime accepts RFC 3339 and refuses impossible dates and times", () => {
  for (const ok of ["2026-11-24T12:00:00Z", "2026-11-24t12:00:00z", "2026-11-24T12:00:00.123+05:30", "2028-02-29T00:00:00Z", "2026-06-30T23:59:60Z"]) {
    assert.equal(isDateTime(ok), true, ok);
  }
  for (const bad of ["2026-11-24", "2026-11-24 12:00:00Z", "2026-11-24T12:00:00", "2027-02-29T00:00:00Z", "2026-04-31T00:00:00Z",
    "2026-13-01T00:00:00Z", "2026-11-24T24:00:00Z", "2026-11-24T12:60:00Z", "2026-11-24T12:00:00+24:00", "1900-02-29T00:00:00Z"]) {
    assert.equal(isDateTime(bad), false, bad);
  }
  assert.equal(isDateTime("2000-02-29T00:00:00Z"), true);
});

test("the registry refuses a keyword it does not implement, rather than ignore it", () => {
  const registry = new SchemaRegistry();
  assert.throws(() => registry.add({ $id: "a", type: "object", oneOf: [] }), /keyword "oneOf" is not supported/);
  assert.throws(() => registry.add({ $id: "b", properties: { x: { minProperties: 1 } } }), /#\/properties\/x: keyword "minProperties"/);
  assert.throws(() => registry.add({ $id: "c", type: "string", format: "email" }), /format "email" is not supported/);
  assert.throws(() => registry.add({ $id: "d", type: "text" }), /unknown type "text"/);
  assert.throws(() => registry.add({ $id: "e", properties: { x: { $id: "inner" } } }), /nested \$id/);
  assert.throws(() => registry.add({ type: "object" }), /needs a string \$id/);
});

test("the registry refuses a duplicate $id and a $ref to nothing", () => {
  const registry = new SchemaRegistry();
  registry.add({ $id: "a", $ref: "b" });
  assert.throws(() => registry.add({ $id: "a" }), /already loaded/);
  assert.throws(() => registry.resolveAll(), /\$ref b points at a schema that is not loaded/);
  const other = new SchemaRegistry();
  other.add({ $id: "c", $ref: "#/$defs/missing" });
  assert.throws(() => other.resolveAll(), /points at nothing/);
});

test("if/then/else, allOf, const, enum and items are applied", () => {
  const registry = new SchemaRegistry();
  registry.add({
    $id: "t",
    type: "object",
    properties: { kind: { enum: ["a", "b"] }, list: { type: "array", minItems: 1, maxItems: 2, items: { type: "integer" } } },
    allOf: [{ if: { properties: { kind: { const: "a" } } }, then: { required: ["list"] }, else: { required: ["note"] } }],
  });
  assert.equal(registry.validate("t", { kind: "a", list: [1] }).ok, true);
  assert.deepEqual(registry.validate("t", { kind: "a" }).errors, [{ path: "/list", message: "is required" }]);
  assert.deepEqual(registry.validate("t", { kind: "b" }).errors, [{ path: "/note", message: "is required" }]);
  assert.deepEqual(registry.validate("t", { kind: "a", list: [1, "x", 3] }).errors.map((e) => e.path), ["/list", "/list/1"]);
  assert.deepEqual(registry.validate("t", { kind: "a", list: [] }).errors.map((e) => e.message), ["must have at least 1 items"]);
});

test("a type mismatch is reported once, without cascading errors", () => {
  const registry = new SchemaRegistry();
  registry.add({ $id: "t", type: "object", required: ["a"], properties: { a: { type: "string", minLength: 2 } } });
  assert.deepEqual(registry.validate("t", []).errors, [{ path: "", message: "must be object, not array" }]);
  assert.deepEqual(registry.validate("t", { a: 5 }).errors, [{ path: "/a", message: "must be string, not number" }]);
  assert.deepEqual(registry.validate("t", null).errors, [{ path: "", message: "must be object, not null" }]);
});

test("pointer segments escape ~ and /", () => {
  const registry = new SchemaRegistry();
  registry.add({ $id: "t", type: "object", additionalProperties: false });
  assert.deepEqual(registry.validate("t", { "a/b~c": 1 }).errors, [{ path: "/a~1b~0c", message: "is not an allowed property" }]);
});

test("the event schema refers to the intake request by its $id", async () => {
  const { validate } = await loadSchemas();
  const event = {
    id: "crm:evt-1",
    source: "crm",
    sourceEvent: "deal.won",
    receivedAt: "2026-11-24T12:00:00Z",
    signature: { scheme: "timestamp-header", keyIndex: 0, signedAt: "2026-11-24T12:00:00Z" },
    request: valid(),
  };
  assert.equal(validate("event", event).ok, true);
  assert.deepEqual(paths(validate("event", { ...event, request: { ...valid(), title: "x" } })), ["/request/title"]);
  assert.deepEqual(paths(validate("event", { ...event, signature: { ...event.signature, scheme: "none" } })), ["/signature/scheme"]);
});

test("isDateTime takes a fraction of at most nine digits, so a date cannot carry a field of any length", () => {
  assert.equal(isDateTime("2026-11-24T09:00:00.123456789Z"), true);
  assert.equal(isDateTime("2026-11-24T09:00:00.1234567890Z"), false);
  assert.equal(isDateTime(`2026-11-24T09:00:00.${"1".repeat(1_000_000)}Z`), false);
});

