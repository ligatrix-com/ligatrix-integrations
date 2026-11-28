// Durable state on plain files: the idempotency keys already delivered and
// the dead-letter queue. Each is one JSON file, and every change is
//   lock -> read -> change -> write a temporary file -> fsync -> rename -> unlock
// so a reader sees the old file or the new one, never half of one, and two
// processes sharing a folder never lose each other's writes.

import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 15_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Write `value` as JSON to `path` atomically, readable by the owner only. */
export async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temp, "w", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Read JSON from `path`, or return `fallback` when the file does not exist. */
export async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return structuredClone(fallback);
    if (error instanceof SyntaxError) throw new Error(`${path} is not valid JSON: ${error.message}`);
    throw error;
  }
}

const queues = new Map();

/**
 * Run `fn` holding an exclusive lock on `path`: a `<path>.lock` file created
 * with O_EXCL, so it works across processes. A lock older than 10 s is taken
 * to belong to a process that died, and is removed.
 */
export async function withLock(path, fn) {
  // Within one process, wait in line rather than spinning on the lock file.
  const previous = queues.get(path) ?? Promise.resolve();
  let release;
  const mine = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => mine);
  queues.set(path, tail);
  await previous;
  const lock = `${path}.lock`;
  try {
    await mkdir(dirname(path), { recursive: true });
    const started = Date.now();
    for (let wait = 2; ; wait = Math.min(wait * 2, 50)) {
      try {
        const handle = await open(lock, "wx", 0o600);
        await handle.writeFile(`${process.pid}\n`);
        await handle.close();
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
        if (age > LOCK_STALE_MS) {
          await unlink(lock).catch(() => {});
          continue;
        }
        if (Date.now() - started > LOCK_TIMEOUT_MS) throw new Error(`could not lock ${path} within ${LOCK_TIMEOUT_MS / 1000} s`);
        await sleep(wait + Math.random() * wait);
      }
    }
    try {
      return await fn();
    } finally {
      await unlink(lock).catch(() => {});
    }
  } finally {
    release();
    if (queues.get(path) === tail) queues.delete(path);
  }
}

/** A JSON file changed only under its lock. */
export class JsonFile {
  constructor(path, empty) {
    this.path = path;
    this.empty = empty;
  }

  read() {
    return readJson(this.path, this.empty);
  }

  /** `change(data)` edits `data` in place and returns a result; the file is written after it. */
  update(change) {
    return withLock(this.path, async () => {
      const data = await this.read();
      const result = await change(data);
      await writeJsonAtomic(this.path, data);
      return result;
    });
  }
}

/** Ten minutes: longer than the default retry schedule takes. */
export const DEFAULT_LEASE_MS = 10 * 60 * 1000;

/**
 * Idempotency keys. `reserve` marks a key as being delivered, atomically, so
 * two copies of one webhook arriving together cannot both be delivered.
 * A reservation not completed within the lease (the process died while
 * delivering) can be taken again; a delivered key never can.
 */
export class IdempotencyStore {
  constructor(dir, { leaseMs = DEFAULT_LEASE_MS } = {}) {
    this.file = new JsonFile(join(dir, "idempotency.json"), { keys: {} });
    this.leaseMs = leaseMs;
  }

  /** `{ reserved: true }`, or `{ reserved: false, entry }` when the key is delivered or being delivered. */
  reserve(key, now = new Date()) {
    return this.file.update((data) => {
      const entry = data.keys[key];
      const live = entry && (entry.state === "delivered" || now.getTime() - Date.parse(entry.reservedAt) < this.leaseMs);
      if (live) return { reserved: false, entry };
      data.keys[key] = { state: "pending", reservedAt: now.toISOString() };
      return { reserved: true };
    });
  }

  /** Record that `key` was delivered, with the portal's request id. */
  complete(key, { requestId, duplicateAtPortal = false, now = new Date() } = {}) {
    return this.file.update((data) => {
      const entry = { state: "delivered", reservedAt: data.keys[key]?.reservedAt ?? now.toISOString(), deliveredAt: now.toISOString() };
      if (requestId !== undefined) entry.requestId = requestId;
      if (duplicateAtPortal) entry.duplicateAtPortal = true;
      data.keys[key] = entry;
      return entry;
    });
  }

  /** Give a reservation back, so a later copy of the webhook can be delivered. */
  release(key) {
    return this.file.update((data) => {
      if (data.keys[key]?.state === "pending") delete data.keys[key];
    });
  }

  async get(key) {
    return (await this.file.read()).keys[key];
  }

  async all() {
    return (await this.file.read()).keys;
  }
}

/** The most entries the dead-letter queue keeps. */
export const DEAD_LETTER_MAX_ENTRIES = 1000;

/**
 * The most bytes an entry may take as written when it is added. Past that, the webhook or event it holds is
 * replaced by its size and SHA-256, so no field, however it got there, can make an entry large.
 */
export const DEAD_LETTER_MAX_ENTRY_BYTES = 68 * 1024;

// An event is measured as the JSON it would be written as; a webhook's body as the raw text it arrived as.
const omitted = (value) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return { bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") };
};

/** The most replays an entry keeps (the latest), and the longest outcome each keeps, in characters. */
export const DEAD_LETTER_MAX_REPLAYS = 10;
export const DEAD_LETTER_MAX_OUTCOME = 500;

const cut = (text, max) => {
  const points = [...text];
  return points.length <= max ? text : `${points.slice(0, max - 1).join("")}…`;
};

/**
 * The dead-letter queue: numbered entries, opened by a failure, resolved by a replay.
 * It holds at most `maxEntries`. When an entry is added past that, the oldest resolved
 * entries go first, then the oldest open ones, and `dropped` counts every entry removed
 * that way, so a flood of refused webhooks cannot grow the file without end.
 */
export class DeadLetterQueue {
  constructor(dir, { maxEntries = DEAD_LETTER_MAX_ENTRIES } = {}) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error("maxEntries must be a positive integer");
    this.file = new JsonFile(join(dir, "dead-letter.json"), { next: 1, entries: [] });
    this.maxEntries = maxEntries;
  }

  /** Add an entry and return it with its id, `DLQ-0001` and up. */
  add(fields) {
    return this.file.update((data) => {
      const entry = { id: `DLQ-${String(data.next).padStart(4, "0")}`, status: "open", replays: [], ...fields };
      if (Buffer.byteLength(JSON.stringify(entry)) > DEAD_LETTER_MAX_ENTRY_BYTES) {
        if (entry.event !== undefined) {
          entry.eventOmitted = omitted(entry.event);
          delete entry.event;
        }
        if (entry.webhook !== undefined) {
          entry.bodyOmitted = omitted(entry.webhook.body);
          delete entry.webhook;
        }
      }
      data.next += 1;
      data.entries.push(entry);
      while (data.entries.length > this.maxEntries) {
        const oldest = data.entries.findIndex((item) => item.status === "resolved");
        data.entries.splice(oldest === -1 ? 0 : oldest, 1);
        data.dropped = (data.dropped ?? 0) + 1;
      }
      return entry;
    });
  }

  /** Entries, oldest first; only open ones unless `all` is true. */
  async list({ all = false } = {}) {
    const { entries } = await this.file.read();
    return all ? entries : entries.filter((entry) => entry.status === "open");
  }

  async get(id) {
    return (await this.file.read()).entries.find((entry) => entry.id === id);
  }

  /** Record a replay of `id`; `resolved` closes the entry. */
  recordReplay(id, { at = new Date(), outcome, resolved }) {
    return this.file.update((data) => {
      const entry = data.entries.find((item) => item.id === id);
      if (!entry) throw new Error(`no dead-letter entry ${id}`);
      // What the portal answered is quoted in the outcome: cut it, and keep only the latest replays,
      // so replaying an entry again and again cannot grow the file.
      entry.replays.push({ at: at.toISOString(), outcome: cut(String(outcome), DEAD_LETTER_MAX_OUTCOME) });
      if (entry.replays.length > DEAD_LETTER_MAX_REPLAYS) {
        entry.replaysDropped = (entry.replaysDropped ?? 0) + entry.replays.length - DEAD_LETTER_MAX_REPLAYS;
        entry.replays.splice(0, entry.replays.length - DEAD_LETTER_MAX_REPLAYS);
      }
      if (resolved) entry.status = "resolved";
      return entry;
    });
  }
}
