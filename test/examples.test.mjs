import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { receive } from "../src/receive.mjs";
import { loadSchemas } from "../src/schema.mjs";
import { EXAMPLE } from "../test-support/helpers.mjs";

const WEBHOOKS = join(EXAMPLE, "webhooks");
const PAYLOADS = join(EXAMPLE, "payloads");
const names = (await readdir(WEBHOOKS)).filter((n) => n.endsWith(".webhook.json")).sort();
const read = async (dir, name) => JSON.parse(await readFile(join(dir, name), "utf8"));

// What each recorded webhook is there to show.
const EXPECTED = {
  "01-crm-deal-won": { status: "event", type: "purchase", keyIndex: 0 },
  "02-crm-access-requested": { status: "event", type: "access", keyIndex: 1 },
  "03-helpdesk-ticket-created": { status: "event", type: "support", keyIndex: 0 },
  "04-helpdesk-ticket-resent": { status: "event", type: "support", keyIndex: 0 },
  "05-payments-refund-requested": { status: "event", type: "refund", keyIndex: 0 },
  "06-forms-change-request": { status: "event", type: "change", keyIndex: 0 },
  "07-forms-purchase-request-altered": { status: "refused", code: "mismatch" },
  "08-crm-contact-updated": { status: "ignored" },
};

test("the example holds the eight webhooks the README describes, each a valid webhook record", async () => {
  assert.deepEqual(names.map((n) => n.replace(".webhook.json", "")), Object.keys(EXPECTED));
  const { validate } = await loadSchemas();
  for (const name of names) assert.deepEqual(validate("webhook", await read(WEBHOOKS, name)).errors, [], name);
});

test("each webhook does what it is there to show, measured from its own receivedAt", async () => {
  const config = await loadConfig({ cwd: EXAMPLE, env: {} });
  for (const name of names) {
    const webhook = await read(WEBHOOKS, name);
    const result = await receive(webhook, { secrets: config.sources[webhook.source].secrets, now: Date.parse(webhook.receivedAt) });
    const expected = EXPECTED[name.replace(".webhook.json", "")];
    assert.equal(result.status, expected.status, name);
    if (expected.type) assert.deepEqual([result.event.request.type, result.event.signature.keyIndex], [expected.type, expected.keyIndex], name);
    if (expected.code) assert.equal(result.code, expected.code, name);
  }
});

test("the resent ticket is the same event as the first, so it can only be a duplicate", async () => {
  const first = await read(WEBHOOKS, "03-helpdesk-ticket-created.webhook.json");
  const resent = await read(WEBHOOKS, "04-helpdesk-ticket-resent.webhook.json");
  assert.equal(resent.body, first.body);
  assert.ok(Date.parse(resent.receivedAt) > Date.parse(first.receivedAt));
});

test("each signed body is its payload file, compacted; the altered one differs in its amount only", async () => {
  const payloads = (await readdir(PAYLOADS)).sort();
  for (const name of names) {
    const prefix = name.slice(0, 2);
    const file = payloads.find((p) => p.startsWith(prefix));
    const webhook = await read(WEBHOOKS, name);
    if (!file) {
      assert.equal(prefix, "04", "only the resent ticket reuses another file's payload");
      continue;
    }
    const compact = JSON.stringify(await read(PAYLOADS, file));
    if (prefix === "07") {
      assert.notEqual(webhook.body, compact);
      assert.equal(webhook.body.replace("9,240.50", "1,240.50"), compact);
    } else {
      assert.equal(webhook.body, compact, name);
    }
  }
});

test("every record in the example is labelled as demo data", async () => {
  for (const name of await readdir(PAYLOADS)) assert.match(await readFile(join(PAYLOADS, name), "utf8"), /demo/i, name);
});
