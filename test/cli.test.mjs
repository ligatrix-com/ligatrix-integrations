import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { EXIT, parseArgs, UsageError } from "../src/cli.mjs";
import { createReceiver } from "../src/receiver.mjs";
import { EXAMPLE, ROOT, cli, fakeClock, payload, tempDir } from "../test-support/helpers.mjs";

const exec = promisify(execFile);
const VERSION = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")).version;

async function withPortal(options, fn) {
  const token = "cli-test-token";
  const receiver = createReceiver({ token, ...options });
  const url = await receiver.listen();
  try {
    return await fn({ receiver, env: { PORTAL_URL: url, PORTAL_INTAKE_TOKEN: token, INTEGRATIONS_STORE: await tempDir() } });
  } finally {
    await receiver.close();
  }
}

test("help, version and an empty call", async () => {
  const help = await cli(["--help"]);
  assert.equal(help.code, EXIT.OK);
  assert.match(help.stdout, /^integrations: turn signed webhooks into intake requests/);
  for (const command of ["replay", "listen", "verify", "dlq", "sign", "validate", "schemas"]) assert.match(help.stdout, new RegExp(`^  ${command}\\b`, "m"));
  assert.equal((await cli(["help", "dlq"])).stdout.startsWith("Usage: integrations dlq list"), true);
  assert.equal((await cli(["replay", "--help"])).code, EXIT.OK);
  assert.deepEqual(await cli(["--version"]), { code: EXIT.OK, stdout: `${VERSION}\n`, stderr: "" });
  assert.equal((await cli([])).code, EXIT.USAGE);
});

test("an unknown command or option is a usage error, exit 2, on stderr", async () => {
  const unknown = await cli(["deploy"]);
  assert.deepEqual([unknown.code, unknown.stdout], [EXIT.USAGE, ""]);
  assert.match(unknown.stderr, /unknown command "deploy"/);
  const option = await cli(["replay", "x", "--fast"]);
  assert.deepEqual([option.code, option.stderr.split("\n")[0]], [EXIT.USAGE, "error: unknown option --fast"]);
  assert.equal((await cli(["help", "deploy"])).code, EXIT.USAGE);
  assert.equal((await cli(["replay"])).code, EXIT.USAGE);
  assert.equal((await cli(["replay", "does-not-exist"])).code, EXIT.USAGE);
});

test("parseArgs reads --flag value, --flag=value, booleans and --", () => {
  const spec = { store: "string", json: "boolean" };
  assert.deepEqual(parseArgs(["a", "--store", "s", "--json", "--", "--b"], spec), { positionals: ["a", "--b"], options: { store: "s", json: true } });
  assert.deepEqual(parseArgs(["--store=x=y"], spec).options, { store: "x=y" });
  for (const args of [["--store"], ["--store", "--json"], ["--json=1"], ["-x"], ["--nope"]]) assert.throws(() => parseArgs(args, spec), UsageError, args.join(" "));
});

test("replay refuses to start without a portal address or an intake token", async () => {
  const store = await tempDir();
  const noUrl = await cli(["replay", "webhooks"], { cwd: EXAMPLE, env: { INTEGRATIONS_STORE: store, PORTAL_URL: "" } });
  assert.equal(noUrl.code, EXIT.FAILED);
  assert.match(noUrl.stderr, /no intake token: set PORTAL_INTAKE_TOKEN/);
  const noToken = await cli(["replay", "webhooks", "--config", "../../package.json"], { cwd: EXAMPLE, env: { INTEGRATIONS_STORE: store } });
  assert.equal(noToken.code, EXIT.FAILED);
  assert.match(noToken.stderr, /unknown setting "name"/, "a file that is not a config is refused, not half read");
});

test("replay delivers the example folder, then replaying it again drops every one as a duplicate", async () => {
  await withPortal({ failures: { "payments:pevt-883": 1 } }, async ({ receiver, env }) => {
    const first = await cli(["replay", "webhooks"], { cwd: EXAMPLE, env, clock: fakeClock() });
    assert.equal(first.code, EXIT.FAILED, "one webhook was dead-lettered, so the run says so");
    const lines = first.stdout.trim().split("\n");
    assert.equal(lines.at(-1), "8 webhooks: 5 delivered, 1 duplicate dropped, 1 ignored, 1 dead-lettered");
    assert.match(first.stdout, /payments:pevt-883 +refund +delivered as REQ-\d{4} \(retried after 503\)/);
    assert.match(first.stdout, /helpdesk:hd-90311 +support +duplicate dropped, already REQ-0003/);
    assert.match(first.stdout, /forms +refused +signature does not match -> DLQ-0001/);
    assert.equal(receiver.requests.length, 5);

    const second = await cli(["replay", "webhooks"], { cwd: EXAMPLE, env, clock: fakeClock() });
    assert.equal(second.stdout.trim().split("\n").at(-1), "8 webhooks: 0 delivered, 6 duplicate dropped, 1 ignored, 1 dead-lettered");
    assert.equal(receiver.requests.length, 5, "nothing reached the portal twice");
  });
});

test("replay --json prints one outcome per file", async () => {
  await withPortal({}, async ({ env }) => {
    const { code, stdout } = await cli(["replay", "webhooks/01-crm-deal-won.webhook.json", "--json"], { cwd: EXAMPLE, env, clock: fakeClock() });
    assert.equal(code, EXIT.OK);
    const [outcome] = JSON.parse(stdout);
    assert.deepEqual([outcome.file, outcome.result, outcome.requestId, outcome.history], ["webhooks/01-crm-deal-won.webhook.json", "delivered", "REQ-0001", undefined]);
  });
});

test("dlq list, show and replay", async () => {
  await withPortal({}, async ({ env }) => {
    const io = { cwd: EXAMPLE, env, clock: fakeClock() };
    await cli(["replay", "webhooks"], io);
    const list = await cli(["dlq", "list"], io);
    assert.equal(list.code, EXIT.OK);
    assert.match(list.stdout, /^DLQ-0001 {2}open {2}verify {4}forms {5}signature does not match$/m);
    assert.match(list.stdout, /^1 open entry in the dead-letter queue$/m);

    const show = await cli(["dlq", "show", "DLQ-0001"], io);
    const entry = JSON.parse(show.stdout);
    assert.deepEqual([entry.id, entry.stage, entry.webhook.source], ["DLQ-0001", "verify", "forms"]);
    assert.equal((await cli(["dlq", "show", "DLQ-0404"], io)).code, EXIT.FAILED);

    const replayed = await cli(["dlq", "replay", "DLQ-0001"], io);
    assert.equal(replayed.code, EXIT.FAILED, "the altered body still does not match");
    assert.match(replayed.stdout, /DLQ-0001 still refused: signature does not match/);
    const all = await cli(["dlq", "list", "--all", "--json"], io);
    assert.equal(JSON.parse(all.stdout)[0].replays.length, 1);
    assert.equal((await cli(["dlq", "replay"], io)).code, EXIT.USAGE);
    assert.equal((await cli(["dlq", "replay", "DLQ-0001", "--all"], io)).code, EXIT.USAGE);
    assert.equal((await cli(["dlq", "drop"], io)).code, EXIT.USAGE);
  });
});

test("the dead-letter limits are set with --dead-letter-max-body-bytes and --dead-letter-max-entries, and a bad value is a usage error", async () => {
  const dir = await tempDir();
  const record = (name, body) => writeFile(join(dir, `${name}.webhook.json`), JSON.stringify({ source: "crm", receivedAt: new Date().toISOString(), headers: {}, body }));
  await record("a", "\u0001".repeat(200));
  await record("b", "small");
  await record("c", "small too");
  const store = await tempDir();
  const env = { INTEGRATIONS_STORE: store, PORTAL_URL: "http://127.0.0.1:9", PORTAL_INTAKE_TOKEN: "t" };
  const run = await cli(["replay", dir, "--dead-letter-max-body-bytes", "1000", "--dead-letter-max-entries", "2"], { cwd: EXAMPLE, env });
  assert.equal(run.code, EXIT.FAILED);
  const file = JSON.parse(await readFile(join(store, "dead-letter.json"), "utf8"));
  assert.deepEqual([file.entries.length, file.dropped], [2, 1]);
  assert.ok(file.entries.every((entry) => entry.webhook !== undefined));
  for (const bad of ["0", "-1", "ten", "1.5"]) {
    const refused = await cli(["replay", dir, `--dead-letter-max-entries=${bad}`], { cwd: EXAMPLE, env });
    assert.equal(refused.code, EXIT.USAGE);
    assert.match(refused.stderr, /--dead-letter-max-entries must be a positive whole number/);
  }
  const first = await cli(["replay", dir, "--dead-letter-max-body-bytes", "1000"], { cwd: EXAMPLE, env: { ...env, INTEGRATIONS_STORE: await tempDir() } });
  assert.equal(first.code, EXIT.FAILED);
});

test("dlq list on an empty store says so, and needs no portal", async () => {
  const { code, stdout } = await cli(["dlq", "list"], { cwd: EXAMPLE, env: { INTEGRATIONS_STORE: await tempDir() } });
  assert.deepEqual([code, stdout], [EXIT.OK, "The dead-letter queue is empty.\n"]);
});

test("verify checks the example without delivering anything", async () => {
  const { code, stdout } = await cli(["verify", "webhooks"], { cwd: EXAMPLE });
  assert.equal(code, EXIT.FAILED);
  assert.match(stdout, /02-crm-access-requested\.webhook\.json: crm:evt-7740, access, key 1, signed /);
  assert.match(stdout, /07-forms-purchase-request-altered\.webhook\.json: refused at verify, signature does not match/);
  assert.equal(stdout.trim().split("\n").length, 8);
});

test("sign makes a webhook that verify accepts, with the configured current key", async () => {
  const dir = await tempDir();
  await writeFile(join(dir, "payload.json"), JSON.stringify(payload("payments")));
  await writeFile(join(dir, "integrations.config.json"), JSON.stringify({ sources: { payments: { secrets: ["first-secret-abc", "second-secret-abc"] } } }));
  const signedRun = await cli(["sign", "payload.json", "--source", "payments", "--at", "2026-11-24T12:00:00Z", "--id", "msg-42"], { cwd: dir });
  assert.equal(signedRun.code, EXIT.OK);
  const webhook = JSON.parse(signedRun.stdout);
  assert.deepEqual([webhook.receivedAt, webhook.headers["webhook-id"], webhook.headers["webhook-timestamp"]], ["2026-11-24T12:00:00Z", "msg-42", "1795521600"]);
  await writeFile(join(dir, "one.webhook.json"), signedRun.stdout);
  assert.equal((await cli(["verify", "one.webhook.json"], { cwd: dir })).code, EXIT.OK);
  assert.equal((await cli(["sign", "payload.json", "--source", "mailer"], { cwd: dir })).code, EXIT.USAGE);
  assert.equal((await cli(["sign", "payload.json", "--source", "crm"], { cwd: dir })).code, EXIT.FAILED, "no secrets for crm");
  assert.equal((await cli(["sign", "payload.json", "--source", "payments", "--at", "soon"], { cwd: dir })).code, EXIT.USAGE);
});

test("validate and schemas", async () => {
  const ok = await cli(["validate", "examples/corvane-webhooks/webhooks/01-crm-deal-won.webhook.json", "--schema", "webhook"]);
  assert.equal(ok.code, EXIT.OK);
  const bad = await cli(["validate", "package.json", "--schema", "intake-request"]);
  assert.equal(bad.code, EXIT.FAILED);
  assert.match(bad.stdout, /is not a valid intake-request: \d+ errors/);
  assert.equal((await cli(["validate", "package.json", "--schema", "nope"])).code, EXIT.USAGE);
  const list = await cli(["schemas"]);
  assert.equal(list.stdout.trim().split("\n").length, 8);
  assert.match(list.stdout, /^event +schemas\/event\.schema\.json +https:\/\/github\.com\/ligatrix-com\/ligatrix-integrations\/schemas\/event\.schema\.json$/m);
});

test("listen takes a webhook over HTTP and delivers it, then stops cleanly", async () => {
  await withPortal({}, async ({ receiver, env }) => {
    const out = [];
    let stop;
    const stopped = new Promise((done) => { stop = done; });
    let ready;
    const listening = new Promise((done) => { ready = done; });
    const run = cli(["listen", "--port", "0"], {
      cwd: EXAMPLE,
      env,
      stop: stopped,
      stdout: { isTTY: false, write: (s) => { out.push(s); if (s.startsWith("Delivering")) ready(); } },
    });
    await listening;
    const url = /Listening on (http:\/\/[^/]+)/.exec(out.join(""))[1];
    // A live webhook must be fresh: sign it now with the example's crm key.
    const signed = await cli(["sign", "payloads/01-crm-deal-won.json", "--source", "crm"], { cwd: EXAMPLE });
    const webhook = JSON.parse(signed.stdout);
    const res = await fetch(`${url}/webhooks/crm`, { method: "POST", headers: webhook.headers, body: webhook.body });
    assert.deepEqual([res.status, await res.json()], [200, { result: "delivered" }]);
    stop();
    assert.equal((await run).code, EXIT.OK);
    assert.equal(receiver.requests.length, 1);
    assert.match(out.join(""), /crm:evt-7731 +purchase +delivered as REQ-0001/);
  });
});

test("the installed command runs as a real process", async () => {
  const { stdout } = await exec(process.execPath, [join(ROOT, "bin", "integrations.mjs"), "--version"]);
  assert.equal(stdout, `${VERSION}\n`);
  await assert.rejects(exec(process.execPath, [join(ROOT, "bin", "integrations.mjs"), "nope"]), (error) => error.code === 2);
});
