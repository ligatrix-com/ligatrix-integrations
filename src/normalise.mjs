// Helpers every source normaliser uses, so each one produces a request the
// portal accepts: a title of 3 to 140 characters, details within 4,000, an id
// in the allowed alphabet, money in integer cents, times in RFC 3339.

export const TITLE_MAX = 140;
export const DETAILS_MAX = 4000;
export const ID_MAX = 128;
export const AMOUNT_MAX = 100_000_000_000;

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** A payload that verified but cannot become a request. */
export class NormaliseError extends Error {
  constructor(message, errors = []) {
    super(message);
    this.name = "NormaliseError";
    this.errors = errors;
  }
}

/** Cut `text` to at most `max` code points, ending with an ellipsis when cut. */
export function clip(text, max) {
  const points = [...text];
  return points.length <= max ? text : `${points.slice(0, max - 1).join("")}…`;
}

/** One line of text for a title: whitespace collapsed, at most 140 characters. */
export function title(text) {
  const line = String(text).replace(/\s+/g, " ").trim();
  if ([...line].length < 3) throw new NormaliseError(`title "${line}" is shorter than 3 characters`);
  return clip(line, TITLE_MAX);
}

/** Free text for details, at most 4,000 characters; undefined when empty. */
export function details(text) {
  if (text === undefined || text === null) return undefined;
  const trimmed = String(text).trim();
  return trimmed ? clip(trimmed, DETAILS_MAX) : undefined;
}

/** A source's own id made safe for `<source>:<id>`: other characters become "-". */
export function idPart(text) {
  const safe = String(text).replace(/[^A-Za-z0-9._-]/g, "-").slice(0, ID_MAX);
  if (!safe) throw new NormaliseError("the source gave an empty id");
  return safe;
}

/** The email when it is one the portal accepts, otherwise undefined. */
export function email(text) {
  return typeof text === "string" && text.length <= 254 && EMAIL.test(text) ? text : undefined;
}

/** A requester object with a role and, when valid, an email. */
export function requester(role, address) {
  const out = { role: clip(String(role).trim(), 80) };
  const valid = email(address);
  if (valid) out.email = valid;
  return out;
}

/**
 * Major units written as a decimal string ("18,450.5", "12.00") to integer
 * cents, by string arithmetic: no floating point ever touches the amount.
 */
export function toCents(text) {
  const plain = String(text).trim().replace(/,/g, "");
  const m = /^([0-9]{1,12})(?:\.([0-9]{1,2}))?$/.exec(plain);
  if (!m) throw new NormaliseError(`amount "${clip(String(text), 32)}" is not a decimal number with at most 2 decimals`);
  const cents = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(cents) || cents > AMOUNT_MAX) throw new NormaliseError(`amount "${clip(String(text), 32)}" is too large`);
  return cents;
}

/** Unix seconds to an RFC 3339 string in UTC. */
export function fromUnix(seconds) {
  return new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
}

/** Drop keys whose value is undefined, so optional fields are absent, not null. */
export function compact(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}
