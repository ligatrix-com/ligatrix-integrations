// Webhook signature schemes. Each one signs and verifies over the raw bytes of
// the body as they arrived, before any JSON parsing, and compares digests with
// crypto.timingSafeEqual so a comparison takes the same time whichever byte
// differs.
//
// Verification takes a list of secrets: the first is the current one, the
// rest are previous ones still accepted while a rotation is under way. The
// result names which one matched, so the old one can be retired once nothing
// arrives signed with it.

import { createHmac, timingSafeEqual } from "node:crypto";
import { isDateTime } from "./schema.mjs";

export const DEFAULT_TOLERANCE_SECONDS = 300;

/** Why a verification failed. `code` is stable; `reason` is for people. */
export const FAILURE = Object.freeze({
  NO_SECRET: "no-secret",
  MISSING_HEADER: "missing-header",
  MALFORMED_HEADER: "malformed-header",
  MISMATCH: "mismatch",
  NO_TIMESTAMP: "no-timestamp",
  TOO_OLD: "too-old",
  FROM_FUTURE: "from-future",
});

const HEX = /^[0-9a-f]+$/i;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const UNIX_SECONDS = /^[0-9]{1,12}$/;

/** HMAC of `parts` joined with nothing in between, as a Buffer. */
export function hmac(algorithm, secret, ...parts) {
  const mac = createHmac(algorithm, secret);
  for (const part of parts) mac.update(part);
  return mac.digest();
}

/** Constant-time equality for two Buffers; unequal lengths are simply unequal. */
export function safeEqual(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

/** Strict hex decode: null for anything that is not whole bytes of hex. */
export function decodeHex(text) {
  if (typeof text !== "string" || text.length === 0 || text.length % 2 !== 0 || !HEX.test(text)) return null;
  return Buffer.from(text, "hex");
}

/** Strict base64 decode: null for anything that is not canonical, padded base64. */
export function decodeBase64(text) {
  if (typeof text !== "string" || text.length === 0 || !BASE64.test(text)) return null;
  return Buffer.from(text, "base64");
}

/** The body as bytes: a Buffer is used as is, a string is read as UTF-8. */
export function bodyBytes(body) {
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  throw new TypeError("the body must be the raw string or Buffer that was received");
}

/** Headers with lower-case names; repeated headers (arrays) are joined as HTTP joins them. */
export function lowerHeaders(headers = {}) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return out;
}

const fail = (code, reason) => ({ ok: false, code, reason });

function secretList(secrets) {
  return (Array.isArray(secrets) ? secrets : [secrets]).filter((s) => (typeof s === "string" ? s.length > 0 : Buffer.isBuffer(s)));
}

/**
 * Compare every candidate signature with the digest under every secret, and
 * return the index of the first secret that matched one, or -1.
 * Every pair is compared, so the time taken does not depend on which matched.
 */
function matchSecret(secrets, digestFor, candidates) {
  let matched = -1;
  secrets.forEach((secret, index) => {
    const expected = digestFor(secret);
    for (const candidate of candidates) {
      if (safeEqual(expected, candidate) && matched === -1) matched = index;
    }
  });
  return matched;
}

/**
 * Check `signedAt` (Unix seconds) against `now` (milliseconds) with a window of
 * `toleranceSeconds` either side. Returns null when inside the window.
 */
export function checkWindow(signedAt, now, toleranceSeconds = DEFAULT_TOLERANCE_SECONDS) {
  const age = Math.floor(now / 1000) - signedAt;
  if (age > toleranceSeconds) return fail(FAILURE.TOO_OLD, `signed ${age} s ago, more than the ${toleranceSeconds} s allowed`);
  if (-age > toleranceSeconds) return fail(FAILURE.FROM_FUTURE, `signed ${-age} s in the future, more than the ${toleranceSeconds} s allowed`);
  return null;
}

function finish(matched, signedAt, options) {
  if (matched === -1) return fail(FAILURE.MISMATCH, "signature does not match");
  const window = checkWindow(signedAt, options.now ?? Date.now(), options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS);
  if (window) return window;
  return { ok: true, keyIndex: matched, signedAt: new Date(signedAt * 1000).toISOString().replace(".000Z", "Z") };
}

function prepare(options) {
  const secrets = secretList(options.secrets);
  if (secrets.length === 0) return { error: fail(FAILURE.NO_SECRET, "no secret is configured for this source") };
  return { secrets, headers: lowerHeaders(options.headers), body: bodyBytes(options.body) };
}

/**
 * Scheme "timestamp-header": one header carrying a Unix timestamp and one or
 * more versioned signatures, `t=<seconds>,v1=<hex>[,v1=<hex>]`. The signed text
 * is `<seconds>.<body>`, HMAC-SHA256, hex.
 */
export function timestampHeader(header) {
  return {
    name: "timestamp-header",
    sign({ body, secret, secrets, timestamp }) {
      const keys = secretList(secrets ?? secret);
      const bytes = bodyBytes(body);
      const sigs = keys.map((key) => `v1=${hmac("sha256", key, `${timestamp}.`, bytes).toString("hex")}`);
      return { [header]: [`t=${timestamp}`, ...sigs].join(",") };
    },
    verify(options) {
      const { error, secrets, headers, body } = prepare(options);
      if (error) return error;
      const value = headers[header];
      if (value === undefined) return fail(FAILURE.MISSING_HEADER, `no ${header} header`);
      let timestamp;
      const candidates = [];
      for (const part of value.split(",")) {
        const eq = part.indexOf("=");
        if (eq <= 0) return fail(FAILURE.MALFORMED_HEADER, `${header} is not a list of key=value pairs`);
        const key = part.slice(0, eq).trim();
        const val = part.slice(eq + 1).trim();
        if (key === "t") {
          if (timestamp !== undefined || !UNIX_SECONDS.test(val)) return fail(FAILURE.MALFORMED_HEADER, `${header} has a bad or repeated t=`);
          timestamp = Number(val);
        } else if (key === "v1") {
          const bytes = decodeHex(val);
          if (!bytes) return fail(FAILURE.MALFORMED_HEADER, `${header} has a v1 signature that is not hex`);
          candidates.push(bytes);
        }
        // other versions are ignored, so a sender can add a scheme before this side reads it
      }
      if (timestamp === undefined) return fail(FAILURE.MALFORMED_HEADER, `${header} has no t=`);
      if (candidates.length === 0) return fail(FAILURE.MALFORMED_HEADER, `${header} has no v1 signature`);
      const matched = matchSecret(secrets, (key) => hmac("sha256", key, `${timestamp}.`, body), candidates);
      return finish(matched, timestamp, options);
    },
  };
}

/**
 * Scheme "body-hex": HMAC-SHA256 of the body alone, hex, as `sha256=<hex>`.
 * The body is the only signed thing, so the replay window reads the
 * timestamp from a field inside it, once the signature has matched.
 */
export function bodyHex(header, timestampField) {
  return {
    name: "body-hex",
    sign({ body, secret }) {
      return { [header]: `sha256=${hmac("sha256", secretList(secret)[0], bodyBytes(body)).toString("hex")}` };
    },
    verify(options) {
      const { error, secrets, headers, body } = prepare(options);
      if (error) return error;
      const value = headers[header];
      if (value === undefined) return fail(FAILURE.MISSING_HEADER, `no ${header} header`);
      const m = /^sha256=(.+)$/.exec(value.trim());
      const candidate = m ? decodeHex(m[1]) : null;
      if (!candidate) return fail(FAILURE.MALFORMED_HEADER, `${header} must be sha256=<hex>`);
      const matched = matchSecret(secrets, (key) => hmac("sha256", key, body), [candidate]);
      if (matched === -1) return fail(FAILURE.MISMATCH, "signature does not match");
      let signedAt;
      try {
        const stamp = JSON.parse(body.toString("utf8"))?.[timestampField];
        const ms = typeof stamp === "string" && isDateTime(stamp) ? Date.parse(stamp) : NaN;
        if (Number.isFinite(ms)) signedAt = Math.floor(ms / 1000);
      } catch {
        // falls through to the missing-timestamp failure below
      }
      if (signedAt === undefined) return fail(FAILURE.NO_TIMESTAMP, `the signed body has no ${timestampField} timestamp`);
      return finish(matched, signedAt, options);
    },
  };
}

/**
 * Scheme "timestamp-base64": the timestamp in its own header and
 * HMAC-SHA256 of `<seconds>.<body>`, base64, in another.
 */
export function timestampBase64(timestampHeaderName, signatureHeader) {
  return {
    name: "timestamp-base64",
    sign({ body, secret, timestamp }) {
      const digest = hmac("sha256", secretList(secret)[0], `${timestamp}.`, bodyBytes(body));
      return { [timestampHeaderName]: String(timestamp), [signatureHeader]: digest.toString("base64") };
    },
    verify(options) {
      const { error, secrets, headers, body } = prepare(options);
      if (error) return error;
      const stamp = headers[timestampHeaderName];
      const value = headers[signatureHeader];
      if (stamp === undefined) return fail(FAILURE.MISSING_HEADER, `no ${timestampHeaderName} header`);
      if (value === undefined) return fail(FAILURE.MISSING_HEADER, `no ${signatureHeader} header`);
      if (!UNIX_SECONDS.test(stamp.trim())) return fail(FAILURE.MALFORMED_HEADER, `${timestampHeaderName} must be Unix seconds`);
      const candidate = decodeBase64(value.trim());
      if (!candidate) return fail(FAILURE.MALFORMED_HEADER, `${signatureHeader} is not base64`);
      const timestamp = Number(stamp.trim());
      const matched = matchSecret(secrets, (key) => hmac("sha256", key, `${timestamp}.`, body), [candidate]);
      return finish(matched, timestamp, options);
    },
  };
}

/**
 * Scheme "multi-signature": a message id, a timestamp and a space-separated
 * list of `v1,<base64>` signatures, one per key the sender holds, so both
 * sides can rotate keys without a moment where nothing verifies. The signed
 * text is `<id>.<seconds>.<body>`, HMAC-SHA256.
 */
export function multiSignature({ id: idHeader, timestamp: stampHeader, signature: sigHeader }) {
  return {
    name: "multi-signature",
    sign({ body, secret, secrets, timestamp, id }) {
      const bytes = bodyBytes(body);
      const sigs = secretList(secrets ?? secret).map((key) => `v1,${hmac("sha256", key, `${id}.${timestamp}.`, bytes).toString("base64")}`);
      return { [idHeader]: id, [stampHeader]: String(timestamp), [sigHeader]: sigs.join(" ") };
    },
    verify(options) {
      const { error, secrets, headers, body } = prepare(options);
      if (error) return error;
      for (const name of [idHeader, stampHeader, sigHeader]) {
        if (headers[name] === undefined) return fail(FAILURE.MISSING_HEADER, `no ${name} header`);
      }
      const id = headers[idHeader].trim();
      const stamp = headers[stampHeader].trim();
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) return fail(FAILURE.MALFORMED_HEADER, `${idHeader} is not a valid id`);
      if (!UNIX_SECONDS.test(stamp)) return fail(FAILURE.MALFORMED_HEADER, `${stampHeader} must be Unix seconds`);
      const candidates = [];
      for (const entry of headers[sigHeader].trim().split(/\s+/)) {
        const comma = entry.indexOf(",");
        if (comma <= 0) return fail(FAILURE.MALFORMED_HEADER, `${sigHeader} entries must be <version>,<signature>`);
        if (entry.slice(0, comma) !== "v1") continue; // a version this side does not know yet
        const bytes = decodeBase64(entry.slice(comma + 1));
        if (!bytes) return fail(FAILURE.MALFORMED_HEADER, `${sigHeader} has a v1 signature that is not base64`);
        candidates.push(bytes);
      }
      if (candidates.length === 0) return fail(FAILURE.MALFORMED_HEADER, `${sigHeader} has no v1 signature`);
      const timestamp = Number(stamp);
      const matched = matchSecret(secrets, (key) => hmac("sha256", key, `${id}.${timestamp}.`, body), candidates);
      return finish(matched, timestamp, options);
    },
  };
}
