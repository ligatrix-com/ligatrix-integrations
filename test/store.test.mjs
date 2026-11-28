import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { loadSchemas } from "../src/schema.mjs";
import { DeadLetterQueue, IdempotencyStore, JsonFile, readJson, withLock, writeJsonAtomic } from "../src/store.mjs";
import { ROOT, tempDir } from "../test-support/helpers.mjs";

const exec = promisify(execFile);
const STORE = join(ROOT, "src", "store.mjs");

test("writeJsonAtomic writes the whole file, owner-only, and leaves no temporary file", async () => {
  const dir = await tempDir();
  const path = join(dir, "nested", "data.json");
  await writeJsonAtomic(path, { a: 1 });
  await writeJsonAtomic(path, { a: 2, list: [1, 2, 3] });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { a: 2, list: [1, 2, 3] });
  assert.deepEqual(await readdir(join(dir, "nested")), ["data.json"]);
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test("a reader never sees half a file while writes are under way", async () => {
  const path = join(await tempDir(), "data.json");
  const big = (n) => ({ n, rows: Array.from({ length: 2000 }, (_, i) => ({ i, text: "x".repeat(20) })) });
  await writeJsonAtomic(path, big(0));
  const writes = Array.from({ length: 30 }, (_, n) => writeJsonAtomic(path, big(n + 1)));
  let reads = 0;
  const reader = (async () => {
    for (let i = 0; i < 200; i++) {
      const data = JSON.parse(await readFile(path, "utf8")); // throws on a torn file
      assert.equal(data.rows.length, 2000);
      reads++;
    }
  })();
  await Promise.all([...writes, reader]);
  assert.equal(reads, 200);
});

test("readJson returns a copy of the fallback for a missing file, and names a corrupt one", async () => {
  const dir = await tempDir();
  const fallback = { keys: {} };
  const value = await readJson(join(dir, "none.json"), fallback);
  value.keys.x = 1;
  assert.deepEqual(fallback, { keys: {} });
  await writeFile(join(dir, "bad.json"), "{");
  await assert.rejects(readJson(join(dir, "bad.json"), {}), /bad\.json is not valid JSON/);
});

test("updates in one process are applied one after another: none is lost", async () => {
  const file = new JsonFile(join(await tempDir(), "counter.json"), { count: 0 });
  await Promise.all(Array.from({ length: 100 }, () => file.update((data) => { data.count += 1; })));
  assert.equal((await file.read()).count, 100);
});

test("updates from four processes at once are applied one after another: none is lost", async () => {
  const path = join(await tempDir(), "counter.json");
  const script = `
    import { JsonFile } from ${JSON.stringify(STORE)};
    const file = new JsonFile(process.argv[1], { count: 0 });
    for (let i = 0; i < 25; i++) await file.update((d) => { d.count += 1; });
  `;
  await Promise.all(Array.from({ length: 4 }, () => exec(process.execPath, ["--input-type=module", "-e", script, path])));
  assert.equal(JSON.parse(await readFile(path, "utf8")).count, 100);
});

test("withLock clears a lock left behind by a process that died", async () => {
  const path = join(await tempDir(), "data.json");
  await writeFile(`${path}.lock`, "12345\n");
  const old = new Date(Date.now() - 60_000);
  await utimes(`${path}.lock`, old, old);
  const started = Date.now();
  assert.equal(await withLock(path, async () => "ran"), "ran");
  assert.ok(Date.now() - started < 2000);
  await assert.rejects(stat(`${path}.lock`), /ENOENT/);
});

test("withLock releases the lock when the work throws", async () => {
  const path = join(await tempDir(), "data.json");
  await assert.rejects(withLock(path, async () => { throw new Error("boom"); }), /boom/);
  assert.equal(await withLock(path, async () => "again"), "again");
});

test("reserve: of twenty copies arriving together, exactly one is let through", async () => {
  const keys = new IdempotencyStore(await tempDir());
  const results = await Promise.all(Array.from({ length: 20 }, () => keys.reserve("crm:evt-1")));
  assert.equal(results.filter((r) => r.reserved).length, 1);
  assert.equal(results.filter((r) => !r.reserved && r.entry.state === "pending").length, 19);
});

test("reserve across four processes: every key is won exactly once", async () => {
  const dir = await tempDir();
  const script = `
    import { IdempotencyStore } from ${JSON.stringify(STORE)};
    const keys = new IdempotencyStore(process.argv[1]);
    const won = [];
    for (let i = 0; i < 25; i++) if ((await keys.reserve("crm:k" + i)).reserved) won.push(i);
    process.stdout.write(JSON.stringify(won));
  `;
  const runs = await Promise.all(Array.from({ length: 4 }, () => exec(process.execPath, ["--input-type=module", "-e", script, dir])));
  const won = runs.flatMap((r) => JSON.parse(r.stdout)).sort((a, b) => a - b);
  assert.deepEqual(won, Array.from({ length: 25 }, (_, i) => i));
});

test("a delivered key is never reserved again; a released one can be", async () => {
  const keys = new IdempotencyStore(await tempDir(), { leaseMs: 1000 });
  const t = new Date("2026-11-24T12:00:00Z");
  assert.equal((await keys.reserve("a", t)).reserved, true);
  await keys.complete("a", { requestId: "REQ-0001", now: t });
  const later = new Date(t.getTime() + 365 * 86_400_000);
  const again = await keys.reserve("a", later);
  assert.deepEqual([again.reserved, again.entry.state, again.entry.requestId], [false, "delivered", "REQ-0001"]);

  assert.equal((await keys.reserve("b", t)).reserved, true);
  await keys.release("b");
  assert.equal(await keys.get("b"), undefined);
  assert.equal((await keys.reserve("b", t)).reserved, true);
});

test("a reservation left by a process that died mid-delivery expires after its lease", async () => {
  const keys = new IdempotencyStore(await tempDir(), { leaseMs: 60_000 });
  const t = Date.parse("2026-11-24T12:00:00Z");
  assert.equal((await keys.reserve("a", new Date(t))).reserved, true);
  assert.equal((await keys.reserve("a", new Date(t + 59_999))).reserved, false);
  assert.equal((await keys.reserve("a", new Date(t + 60_000))).reserved, true);
});

test("release leaves a delivered key alone", async () => {
  const keys = new IdempotencyStore(await tempDir());
  await keys.reserve("a");
  await keys.complete("a", { requestId: "REQ-0001", duplicateAtPortal: true });
  await keys.release("a");
  const entry = await keys.get("a");
  assert.deepEqual([entry.state, entry.duplicateAtPortal], ["delivered", true]);
  assert.deepEqual(Object.keys(await keys.all()), ["a"]);
});

test("the dead-letter queue numbers entries, lists open ones and resolves on replay", async () => {
  const queue = new DeadLetterQueue(await tempDir());
  const base = { stage: "deliver", reason: "portal answered 400", source: "crm", receivedAt: "2026-11-24T12:00:00Z", failedAt: "2026-11-24T12:00:01Z", attempts: 1 };
  const first = await queue.add(base);
  const second = await queue.add({ ...base, stage: "verify", attempts: 0 });
  assert.deepEqual([first.id, second.id, first.status], ["DLQ-0001", "DLQ-0002", "open"]);
  await queue.recordReplay("DLQ-0001", { at: new Date("2026-11-24T13:00:00Z"), outcome: "delivered as REQ-0009", resolved: true });
  assert.deepEqual((await queue.list()).map((e) => e.id), ["DLQ-0002"]);
  assert.deepEqual((await queue.list({ all: true })).map((e) => e.status), ["resolved", "open"]);
  assert.deepEqual((await queue.get("DLQ-0001")).replays, [{ at: "2026-11-24T13:00:00.000Z", outcome: "delivered as REQ-0009" }]);
  await assert.rejects(queue.recordReplay("DLQ-0404", { outcome: "x" }), /no dead-letter entry DLQ-0404/);
  const { validate } = await loadSchemas();
  for (const entry of await queue.list({ all: true })) assert.deepEqual(validate("dead-letter", entry).errors, []);
});

test("concurrent dead-letter writes keep every entry and a unique id each", async () => {
  const queue = new DeadLetterQueue(await tempDir());
  const base = { stage: "verify", reason: "x", source: "crm", receivedAt: "2026-11-24T12:00:00Z", failedAt: "2026-11-24T12:00:00Z", attempts: 0 };
  await Promise.all(Array.from({ length: 40 }, () => queue.add(base)));
  const ids = (await queue.list()).map((e) => e.id);
  assert.equal(new Set(ids).size, 40);
  assert.equal(ids.at(-1), "DLQ-0040");
});

test("a replay keeps at most 500 characters of its outcome, and an entry keeps its latest 10 replays", async () => {
  const queue = new DeadLetterQueue(await tempDir());
  const { id } = await queue.add({ stage: "deliver", reason: "portal answered 503", source: "crm", receivedAt: "2026-11-24T09:00:00Z", failedAt: "2026-11-24T09:00:01Z", attempts: 5 });
  await queue.recordReplay(id, { outcome: `delivery failed again: ${"x".repeat(1_000_000)}` });
  const once = await queue.get(id);
  assert.equal([...once.replays[0].outcome].length, 500);
  for (let n = 0; n < 59; n += 1) await queue.recordReplay(id, { outcome: `still refused ${n}` });
  const entry = await queue.get(id);
  assert.equal(entry.replays.length, 10);
  assert.equal(entry.replaysDropped, 50);
  assert.equal(entry.replays.at(-1).outcome, "still refused 58");
});

test("an entry over 68 KiB as written keeps its event's or webhook's size and SHA-256 instead of the thing itself", async () => {
  const queue = new DeadLetterQueue(await tempDir());
  const base = { reason: "portal answered 503", source: "crm", receivedAt: "2026-11-24T09:00:00Z", failedAt: "2026-11-24T09:00:01Z", attempts: 3 };
  const big = await queue.add({ ...base, stage: "deliver", event: { id: "crm:evt-1", note: "\u0001".repeat(20_000) } });
  assert.equal(big.event, undefined);
  assert.match(big.eventOmitted.sha256, /^[0-9a-f]{64}$/);
  assert.ok(big.eventOmitted.bytes > 68 * 1024);
  const hook = await queue.add({ ...base, stage: "verify", webhook: { source: "crm", receivedAt: base.receivedAt, headers: {}, body: "\u0001".repeat(20_000) } });
  assert.equal(hook.webhook, undefined);
  assert.equal(hook.bodyOmitted.bytes, 20_000);
  for (const entry of [big, hook]) assert.ok(Buffer.byteLength(JSON.stringify(await queue.get(entry.id))) <= 68 * 1024);
  const small = await queue.add({ ...base, stage: "deliver", event: { id: "crm:evt-2" } });
  assert.deepEqual(small.event, { id: "crm:evt-2" });
});

