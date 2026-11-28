import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONFIG_FILE, DEFAULT_STORE, loadConfig, parseConfig, secretsVariable } from "../src/config.mjs";
import { RETRY_DEFAULTS } from "../src/deliver.mjs";
import { EXAMPLE, tempDir } from "../test-support/helpers.mjs";

test("with no file and no environment, the defaults apply and no source is configured", async () => {
  const cwd = await tempDir();
  const config = await loadConfig({ cwd, env: {} });
  assert.deepEqual(config, { file: undefined, storeDir: join(cwd, DEFAULT_STORE), portal: { url: undefined, token: undefined }, delivery: { ...RETRY_DEFAULTS }, sources: {} });
});

test("the example's file is read, and its store is relative to the folder it is in", async () => {
  const config = await loadConfig({ cwd: EXAMPLE, env: {} });
  assert.equal(config.file, join(EXAMPLE, CONFIG_FILE));
  assert.equal(config.portal.url, "http://127.0.0.1:8080");
  assert.deepEqual(config.delivery, { maxAttempts: 4, baseDelayMs: 200, maxDelayMs: 2000, timeoutMs: 5000 });
  assert.deepEqual(Object.keys(config.sources).sort(), ["crm", "forms", "helpdesk", "payments"]);
  assert.equal(config.sources.crm.secrets.length, 2);
  assert.equal(config.sources.crm.toleranceSeconds, 300);
});

test("the environment overrides the file: portal, token, store and one source's secrets", async () => {
  const env = { PORTAL_URL: "https://portal.example", PORTAL_INTAKE_TOKEN: "t0k3n", INTEGRATIONS_STORE: "/srv/store", INTEGRATIONS_SECRETS_CRM: " new-crm-key-1 , old-crm-key-1 " };
  const config = await loadConfig({ cwd: EXAMPLE, env });
  assert.deepEqual(config.portal, { url: "https://portal.example", token: "t0k3n" });
  assert.equal(config.storeDir, "/srv/store");
  assert.deepEqual(config.sources.crm.secrets, ["new-crm-key-1", "old-crm-key-1"]);
  assert.equal(config.sources.helpdesk.secrets[0], "demo-helpdesk-key-not-for-production");
  assert.equal(secretsVariable("payments"), "INTEGRATIONS_SECRETS_PAYMENTS");
});

test("a token in a file is refused: it is read from the environment only", () => {
  assert.throws(() => parseConfig({ portal: { url: "http://x", token: "secret" } }), /PORTAL_INTAKE_TOKEN only/);
});

test("unknown settings, unknown sources, short secrets and out-of-range numbers are refused", () => {
  const cases = [
    [{ retries: 3 }, /unknown setting "retries"/],
    [{ delivery: { attempts: 3 } }, /unknown setting "attempts"/],
    [{ delivery: { maxAttempts: 0 } }, /maxAttempts: must be a whole number from 1 to 20/],
    [{ delivery: { baseDelayMs: 1.5 } }, /baseDelayMs/],
    [{ sources: { mailer: { secrets: ["12345678"] } } }, /unknown source "mailer" \(known: crm, helpdesk, payments, forms\)/],
    [{ sources: { crm: { secrets: ["short"] } } }, /at least 8 characters/],
    [{ sources: { crm: { secrets: [] } } }, /at least 8 characters/],
    [{ sources: { crm: {} } }, /at least 8 characters/],
    [{ sources: { crm: { secrets: ["12345678"], window: 5 } } }, /unknown setting "window"/],
    [{ sources: { crm: { secrets: ["12345678"], toleranceSeconds: 86_401 } } }, /toleranceSeconds/],
    [{ store: "" }, /must be a folder path/],
    [[], /must be a JSON object/],
    [null, /must be a JSON object/],
  ];
  for (const [raw, message] of cases) assert.throws(() => parseConfig(raw), message, JSON.stringify(raw));
});

test("a named file that is missing or not JSON is refused with its name", async () => {
  const cwd = await tempDir();
  await assert.rejects(loadConfig({ cwd, env: {}, file: "none.json" }), /none\.json: file not found/);
  await writeFile(join(cwd, "bad.json"), "{");
  await assert.rejects(loadConfig({ cwd, env: {}, file: "bad.json" }), /bad\.json: not valid JSON/);
  await writeFile(join(cwd, CONFIG_FILE), "[]");
  await assert.rejects(loadConfig({ cwd, env: {} }), /integrations\.config\.json: must be a JSON object/);
});
