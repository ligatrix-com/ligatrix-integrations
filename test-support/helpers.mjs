// Shared test helpers (kept outside test/ so the runner does not load them as
// a test file): temporary folders, a clock that does not wait, a scripted
// fetch, signed webhooks for every source, an in-process CLI runner, and a
// request body that keeps coming.

import { after } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../src/cli.mjs";
import { SOURCES } from "../src/sources/index.mjs";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const EXAMPLE = join(ROOT, "examples", "corvane-webhooks");

export const CURRENT = "test-secret-current-0001";
export const PREVIOUS = "test-secret-previous-0001";
export const T0 = Date.parse("2026-11-24T12:00:00Z") / 1000;
export const iso = (seconds) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");

const made = [];
after(async () => {
  await Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A fresh, empty temporary folder, removed when the test file ends. */
export async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "integrations-test-"));
  made.push(dir);
  return dir;
}

/** A clock whose sleep returns at once and moves time forward; every wait is recorded. */
export function fakeClock(start = T0 * 1000) {
  let now = start;
  const sleeps = [];
  return {
    sleeps,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  };
}

/**
 * A fetch that answers from a script, one step per call: a status number, an
 * object `{ status, body, headers }`, an Error to throw, or a function of the
 * request. The last step repeats. Every call is recorded.
 */
export function scriptedFetch(steps) {
  const calls = [];
  let n = 0;
  const fetch = async (url, init) => {
    const call = { url, method: init.method, headers: init.headers, body: init.body };
    calls.push(call);
    let step = steps[Math.min(n++, steps.length - 1)];
    if (typeof step === "function") step = await step(call, init);
    if (step instanceof Error) throw step;
    const spec = typeof step === "number" ? { status: step } : step;
    const body = spec.body ?? (spec.status === 201 ? { id: `REQ-${String(n).padStart(4, "0")}`, status: "submitted", duplicate: false } : undefined);
    return new Response(body === undefined ? null : JSON.stringify(body), { status: spec.status, headers: spec.headers });
  };
  return { fetch, calls };
}

/** A network failure as fetch reports it. */
export const networkError = (code = "ECONNREFUSED") => new TypeError("fetch failed", { cause: { code } });

/** A valid payload for each source, at Unix time `t`. */
export function payload(source, t = T0, overrides = {}) {
  const base = {
    crm: {
      id: "evt-1001",
      type: "deal.won",
      createdAt: t - 5,
      data: {
        deal: { id: "D-1", name: "Shelving for bay 4", amount: "1200.50", currency: "USD", notes: "Demo." },
        owner: { role: "Account manager", email: "sales@corvane.example" },
      },
    },
    helpdesk: {
      id: "hd-2001",
      event: "ticket.created",
      sentAt: iso(t),
      ticket: {
        number: 7,
        subject: "Order arrived late",
        description: "Demo.",
        category: "delivery",
        requester: { role: "Store manager", email: "store@corvane.example" },
        createdAt: iso(t - 3),
      },
    },
    payments: {
      id: "pevt-3001",
      type: "refund.requested",
      created: t - 2,
      data: { object: { id: "rf-1", amount: 4999, currency: "usd", reason: "Demo.", order: "SO-1", customerEmail: "a@corvane.example" } },
    },
    forms: {
      submissionId: "sub-4001",
      formId: "purchase-request",
      submittedAt: iso(t - 1),
      answers: { summary: "Forty rolls of stretch wrap", role: "Warehouse manager", amount: "1,240.50", currency: "USD" },
    },
  }[source];
  return { ...base, ...overrides };
}

/**
 * A recorded webhook for `source`, signed at Unix time `t` with `secrets`
 * (the multi-signature and timestamp-header schemes sign with all of them).
 */
export function signed(source, { t = T0, secrets = [CURRENT], body, data = payload(source, t), id = "msg-1" } = {}) {
  const raw = body ?? JSON.stringify(data);
  const headers = SOURCES[source].scheme.sign({ body: raw, secret: secrets[0], secrets, timestamp: t, id });
  return { source, receivedAt: iso(t), headers: { "content-type": "application/json", ...headers }, body: raw };
}

/** Run the CLI in-process and capture what it prints. */
export async function cli(args, { cwd = ROOT, env = {}, isTTY = false, ...io } = {}) {
  let stdout = "";
  let stderr = "";
  const code = await run(args, {
    cwd,
    env,
    stdout: { isTTY, write: (s) => { stdout += s; } },
    stderr: { write: (s) => { stderr += s; } },
    ...io,
  });
  return { code, stdout, stderr };
}

/**
 * POSTs up to `total` bytes to `url` as fast as the server takes them, and
 * resolves when the request ends or its connection is closed:
 * { written, status } (status is null when no answer arrived).
 */
export function streamBody(url, { total, headers = {}, chunkBytes = 64 * 1024 } = {}) {
  const { hostname, port, pathname } = new URL(url);
  return new Promise((resolve) => {
    let written = 0;
    let status = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve({ written, status });
    };
    const req = httpRequest({ host: hostname, port, path: pathname, method: "POST", headers });
    req.on("response", (res) => {
      status = res.statusCode;
      res.resume();
      res.on("end", finish);
      res.on("error", finish);
    });
    req.on("error", finish);
    req.on("close", finish);
    const chunk = Buffer.alloc(chunkBytes, 120);
    const pump = () => {
      while (!done && written < total) {
        written += chunk.length;
        if (!req.write(chunk)) return req.once("drain", pump);
      }
      if (!done) req.end();
    };
    pump();
  });
}
