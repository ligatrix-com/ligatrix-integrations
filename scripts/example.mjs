// The whole path, end to end, on the Corvane example: eight recorded,
// signed webhooks from a CRM, a helpdesk, a payment provider and a form tool
// are verified, normalised, deduped and delivered to a portal intake API.
//
// By default the portal is the in-repo receiver (src/receiver.mjs), which
// implements the intake contract and answers 503 once to show a retry. With
// PORTAL_URL and PORTAL_INTAKE_TOKEN set, it delivers to that portal instead.
//
// Runs on a fresh store in a temporary folder and exits 1 if any step does
// not do what it should, so CI runs it on every push.

import { mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../src/cli.mjs";
import { createReceiver } from "../src/receiver.mjs";
import { DeadLetterQueue } from "../src/store.mjs";

const example = fileURLToPath(new URL("../examples/corvane-webhooks", import.meta.url));
const real = Boolean(process.env.PORTAL_URL && process.env.PORTAL_INTAKE_TOKEN);
const RETRIED = "payments:pevt-883";
const store = await mkdtemp(join(tmpdir(), "integrations-example-"));

let receiver;
let portal = { url: process.env.PORTAL_URL, token: process.env.PORTAL_INTAKE_TOKEN };
if (!real) {
  const token = randomBytes(18).toString("base64url"); // a throwaway token for this run only
  receiver = createReceiver({ token, failures: { [RETRIED]: 1 } });
  portal = { url: await receiver.listen(), token };
}

const env = { ...process.env, NO_COLOR: "1", PORTAL_URL: portal.url, PORTAL_INTAKE_TOKEN: portal.token, INTEGRATIONS_STORE: store };
let captured = "";
const io = { cwd: example, env, stdout: { write: (s) => { captured += s; process.stdout.write(s); } } };

async function step(args, expected) {
  process.stdout.write(`\n$ integrations ${args.join(" ")}\n`);
  captured = "";
  const code = await run(args, io);
  if (code !== expected) throw new Error(`"integrations ${args.join(" ")}" exited ${code}, expected ${expected}`);
  return captured;
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  process.stdout.write(real
    ? `# Delivering to the portal at PORTAL_URL.\n`
    : `# The portal here is the in-repo intake receiver.\n# It answers 503 once, for ${RETRIED}, to show a retry.\n`);

  const replayed = await step(["replay", "webhooks"], 1);
  expect(replayed.includes("8 webhooks: 5 delivered, 1 duplicate dropped, 1 ignored, 1 dead-lettered"), "the replay did not end 5 delivered, 1 duplicate, 1 ignored, 1 dead-lettered");
  expect(/helpdesk:hd-90311 .* duplicate dropped/.test(replayed), "the resent helpdesk ticket was not dropped as a duplicate");
  expect(/forms +refused +signature does not match -> DLQ-0001/.test(replayed), "the altered form submission was not refused for its signature");

  if (!real) {
    const attempts = receiver.log.filter((entry) => entry.key === RETRIED).map((entry) => entry.status);
    expect(attempts.join(",") === "503,201", `${RETRIED} should have been answered 503 then 201, got ${attempts.join(",")}`);
    expect(replayed.includes("delivered as REQ-0004 (retried after 503)"), "the retry is not shown in the output");
    const types = receiver.requests.map((record) => record.request.type).sort().join(",");
    expect(types === "access,change,purchase,refund,support", `the portal holds ${types}`);
    expect(receiver.log.every((entry) => entry.status === 201 || entry.status === 503), "the portal refused a request");
  }

  const entries = await new DeadLetterQueue(store).list();
  expect(entries.length === 1 && entries[0].stage === "verify" && entries[0].reason === "signature does not match",
    "the dead-letter queue should hold exactly the altered submission, refused at its signature");

  await step(["dlq", "list"], 0);

  process.stdout.write("\n# Replaying it changes nothing: the body still does not match its signature.\n");
  const again = await step(["dlq", "replay", "DLQ-0001"], 1);
  expect(again.includes("still refused: signature does not match"), "the replayed entry was not refused again");

  process.stdout.write("\nEvery step did what it should.\n");
} catch (error) {
  process.stderr.write(`\nexample failed: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  await receiver?.close();
  await rm(store, { recursive: true, force: true });
}
