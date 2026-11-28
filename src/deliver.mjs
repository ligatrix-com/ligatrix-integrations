// Delivery to the portal's intake API (POST /api/requests), as its contract
// states it: a bearer token, an Idempotency-Key equal to the externalId, 201
// for a new request, 200 with "duplicate": true for one already seen, 400 for
// an invalid body, 401 for a wrong token, 5xx to try again.
//
// 5xx, 429 and network failures are retried with exponential backoff and
// jitter; every other 4xx is final. The clock and the random source are
// arguments, so the tests run the whole schedule without waiting.

export const RETRY_DEFAULTS = Object.freeze({ maxAttempts: 5, baseDelayMs: 500, maxDelayMs: 30_000, timeoutMs: 10_000 });

export const systemClock = Object.freeze({
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

/** What to do with an HTTP status: "delivered", "retry" or "final". */
export function classify(status) {
  if (status >= 200 && status < 300) return "delivered";
  if (status === 429 || status >= 500) return "retry";
  return "final";
}

/**
 * The wait before attempt `attempt + 1`, after `attempt` failures:
 * exponential, capped, with "equal jitter": half the step is fixed and half
 * is random, so retries from many senders spread out but never come back
 * immediately.
 */
export function backoffDelay(attempt, { baseDelayMs = RETRY_DEFAULTS.baseDelayMs, maxDelayMs = RETRY_DEFAULTS.maxDelayMs } = {}, random = Math.random) {
  const step = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
  return Math.floor(step / 2 + random() * (step / 2));
}

/** A Retry-After header (seconds or an HTTP date) in milliseconds from `now`, or undefined. */
export function retryAfterMs(value, now = Date.now()) {
  if (value === null || value === undefined) return undefined;
  const text = String(value).trim();
  if (/^[0-9]{1,6}$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/** The intake endpoint under a portal's base address. */
export function intakeUrl(base) {
  const url = new URL(base);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`the portal address must be http or https, not ${url.protocol}`);
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}/api/requests`;
}

async function readBody(response) {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

function errorSummary(body) {
  if (!Array.isArray(body?.errors)) return "";
  return body.errors.slice(0, 5).map((e) => `${e.path || "/"} ${e.message}`).join("; ");
}

/**
 * Deliver one intake request.
 *
 * @returns {Promise<{ ok, requestId?, duplicate?, attempts, lastStatus?, reason?, history }>}
 *   `history` holds one entry per attempt: `{ attempt, status? , error?, waitMs? }`.
 */
export async function deliver(request, { url, token, fetch = globalThis.fetch, clock = systemClock, random = Math.random, retry = {} } = {}) {
  if (!url) throw new Error("deliver needs the portal address");
  if (!token) throw new Error("deliver needs the portal's intake token");
  const policy = { ...RETRY_DEFAULTS, ...retry };
  const endpoint = intakeUrl(url);
  const body = JSON.stringify(request);
  const history = [];
  let lastStatus;
  let reason = "";

  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    const record = { attempt };
    history.push(record);
    let response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          "idempotency-key": request.externalId,
        },
        body,
        signal: AbortSignal.timeout(policy.timeoutMs),
      });
    } catch (error) {
      const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
      record.error = timedOut ? `no answer within ${policy.timeoutMs} ms` : `network error: ${error?.cause?.code ?? error?.message ?? error}`;
      reason = record.error;
    }

    let waitHint;
    if (response) {
      lastStatus = record.status = response.status;
      const answer = await readBody(response);
      const kind = classify(response.status);
      if (kind === "delivered") {
        return { ok: true, requestId: answer?.id, duplicate: answer?.duplicate === true, attempts: attempt, lastStatus, history };
      }
      reason = `portal answered ${response.status}${errorSummary(answer) ? `: ${errorSummary(answer)}` : ""}`;
      if (kind === "final") return { ok: false, final: true, attempts: attempt, lastStatus, reason, history };
      waitHint = retryAfterMs(response.headers.get("retry-after"), clock.now());
    }

    if (attempt < policy.maxAttempts) {
      const wait = Math.min(policy.maxDelayMs, Math.max(backoffDelay(attempt, policy, random), waitHint ?? 0));
      record.waitMs = wait;
      await clock.sleep(wait);
    }
  }
  return { ok: false, final: false, attempts: policy.maxAttempts, lastStatus, reason: `gave up after ${policy.maxAttempts} attempts, last: ${reason}`, history };
}
