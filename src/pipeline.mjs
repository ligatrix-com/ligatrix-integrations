// The whole path for one webhook: verify and normalise it, drop it if its
// idempotency key was already delivered, deliver it with retries, and put it
// in the dead-letter queue when it cannot go further. Every outcome is
// returned as a plain object, so a CLI, an HTTP listener or a test can print
// or check it.

import { deliver as deliverRequest, systemClock } from "./deliver.mjs";
import { clip } from "./normalise.mjs";
import { receive } from "./receive.mjs";
import { createHash } from "node:crypto";
import { DeadLetterQueue, IdempotencyStore } from "./store.mjs";

/** The largest a webhook may be, in bytes of the JSON written to the file, for the dead-letter queue to keep it whole. */
export const DEAD_LETTER_MAX_BODY_BYTES = 64 * 1024;

const isShortDate = (value) => typeof value === "string" && value.length <= 35 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(value) && !Number.isNaN(Date.parse(value));

/** The longest reason, in characters, a dead-letter entry keeps; a longer one is cut and ends in « … ». */
export const DEAD_LETTER_MAX_REASON = 500;

// A webhook whose stored form is over the cap is not kept: the entry says how big its body was
// and its SHA-256, so it can still be matched to the sender's own log. The cap is measured on
// the JSON that is written (a control character becomes six bytes there, a lone surrogate six),
// not on the raw body, so the file's size follows from the cap.
function capped(webhook, maxBodyBytes) {
  if (typeof webhook?.body !== "string") return { webhook };
  if (Buffer.byteLength(JSON.stringify(webhook)) <= maxBodyBytes) return { webhook };
  return { bodyOmitted: { bytes: Buffer.byteLength(webhook.body), sha256: createHash("sha256").update(webhook.body).digest("hex") } };
}

/**
 * @param options.storeDir   folder holding idempotency.json and dead-letter.json
 * @param options.sources    { <source>: { secrets: [...], toleranceSeconds? } }
 * @param options.portal     { url, token } of the intake API
 * @param options.retry      { maxAttempts, baseDelayMs, maxDelayMs, timeoutMs }
 * @param options.deadLetterMaxBodyBytes  largest webhook, as the JSON written, kept whole in the queue (default 64 KiB)
 * @param options.deadLetterMaxEntries    most entries the queue keeps (default 1000)
 * @param options.fetch, options.clock, options.random   injectable for tests
 */
export function createPipeline({ storeDir, sources = {}, portal = {}, retry, fetch, clock = systemClock, random, leaseMs, deadLetterMaxEntries, deadLetterMaxBodyBytes = DEAD_LETTER_MAX_BODY_BYTES } = {}) {
  if (!storeDir) throw new Error("createPipeline needs storeDir");
  const keys = new IdempotencyStore(storeDir, { leaseMs });
  const deadLetters = new DeadLetterQueue(storeDir, { maxEntries: deadLetterMaxEntries });
  const now = () => new Date(clock.now());

  const receiveOptions = (webhook, windowFrom) => ({
    secrets: sources[webhook.source]?.secrets ?? [],
    toleranceSeconds: sources[webhook.source]?.toleranceSeconds,
    now: windowFrom,
  });

  async function deliverEvent(event) {
    const reservation = await keys.reserve(event.id, now());
    if (!reservation.reserved) {
      return { result: "duplicate", externalId: event.id, requestId: reservation.entry.requestId, state: reservation.entry.state };
    }
    let sent;
    try {
      sent = await deliverRequest(event.request, { url: portal.url, token: portal.token, fetch, clock, random, retry });
    } catch (error) {
      await keys.release(event.id);
      throw error;
    }
    if (sent.ok) {
      await keys.complete(event.id, { requestId: sent.requestId, duplicateAtPortal: sent.duplicate, now: now() });
      return { result: "delivered", externalId: event.id, requestId: sent.requestId, duplicateAtPortal: sent.duplicate, attempts: sent.attempts, history: sent.history };
    }
    await keys.release(event.id);
    return { result: "failed", externalId: event.id, attempts: sent.attempts, lastStatus: sent.lastStatus, final: sent.final, reason: sent.reason, history: sent.history };
  }

  async function deadLetter(fields) {
    // The reason may quote what was sent; it is clipped, so no field of an entry grows with the input.
    const reason = typeof fields.reason === "string" ? clip(fields.reason, DEAD_LETTER_MAX_REASON) : fields.reason;
    const entry = await deadLetters.add({ ...fields, reason, failedAt: now().toISOString() });
    return entry;
  }

  /**
   * Handle one webhook. `windowFrom` (ms) is the moment its replay window is
   * measured from: now for a live webhook, its receivedAt for a recorded one.
   */
  async function handle(webhook, { windowFrom = clock.now() } = {}) {
    const received = await receive(webhook, receiveOptions(webhook, windowFrom));
    if (received.status === "ignored") return { result: "ignored", source: received.source, sourceEvent: received.sourceEvent, reason: received.reason };
    if (received.status === "refused") {
      const entry = await deadLetter({
        stage: received.stage,
        reason: received.reason,
        source: typeof webhook.source === "string" && /^[a-z][a-z0-9-]{1,31}$/.test(webhook.source) ? webhook.source : "unknown",
        // A recorded file's receivedAt is kept only when it is a short date; otherwise the entry says when it arrived here.
        receivedAt: isShortDate(webhook.receivedAt) ? webhook.receivedAt : now().toISOString(),
        attempts: 0,
        // a record that is not a valid webhook is described by the reason, not kept
        ...(received.code === "bad-webhook" ? {} : capped(webhook, deadLetterMaxBodyBytes)),
      });
      return { result: "dead-lettered", stage: received.stage, code: received.code, reason: received.reason, errors: received.errors, deadLetterId: entry.id, source: entry.source };
    }
    const { event } = received;
    const outcome = await deliverEvent(event);
    if (outcome.result !== "failed") return { ...outcome, type: event.request.type, source: event.source };
    const entry = await deadLetter({
      stage: "deliver",
      reason: outcome.reason,
      source: event.source,
      externalId: event.id,
      receivedAt: isShortDate(event.receivedAt) ? event.receivedAt : now().toISOString(),
      attempts: outcome.attempts,
      ...(outcome.lastStatus ? { lastStatus: outcome.lastStatus } : {}),
      event,
    });
    return { ...outcome, result: "dead-lettered", stage: "deliver", deadLetterId: entry.id, source: event.source };
  }

  /**
   * Try a dead-letter entry again with the current secrets and portal. A
   * webhook refused at the signature or the normaliser is checked again, its
   * replay window measured from when it was first received; one that failed
   * delivery is delivered again. Success resolves the entry.
   */
  async function replay(id) {
    const entry = await deadLetters.get(id);
    if (!entry) return { result: "missing", deadLetterId: id };
    if (entry.status === "resolved") return { result: "already-resolved", deadLetterId: id };
    let outcome;
    if (entry.stage === "deliver" && !entry.event) {
      outcome = { result: "refused", stage: entry.stage, reason: "the event was too large to keep, so the entry cannot be tried again" };
    } else if (entry.stage === "deliver") {
      outcome = await deliverEvent(entry.event);
    } else if (!entry.webhook) {
      outcome = { result: "refused", stage: entry.stage, reason: entry.bodyOmitted ? "the body was too large to keep, so the entry cannot be tried again" : "the entry holds no valid webhook to try again" };
    } else {
      const received = await receive(entry.webhook, receiveOptions(entry.webhook, Date.parse(entry.webhook.receivedAt)));
      if (received.status === "refused") outcome = { result: "refused", stage: received.stage, reason: received.reason };
      else if (received.status === "ignored") outcome = { result: "ignored", reason: received.reason };
      else outcome = await deliverEvent(received.event);
    }
    const resolved = ["delivered", "duplicate", "ignored"].includes(outcome.result);
    const words = {
      delivered: `delivered as ${outcome.requestId ?? "a request"}`,
      duplicate: `already delivered${outcome.requestId ? ` as ${outcome.requestId}` : ""}`,
      ignored: `ignored: ${outcome.reason}`,
      refused: `still refused: ${outcome.reason}`,
      failed: `delivery failed again: ${outcome.reason}`,
    }[outcome.result];
    await deadLetters.recordReplay(id, { at: now(), outcome: words, resolved });
    return { ...outcome, deadLetterId: id, resolved, summary: words };
  }

  return { handle, replay, keys, deadLetters };
}
