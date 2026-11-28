// One webhook in, one event out: check the signature over the raw body,
// parse it, check it against the source's payload schema, normalise it into
// an intake request, and check that against the portal's schema.
//
// Nothing here writes anything or talks to the network, so it is the same
// function for a live webhook and for one replayed from a file.

import { loadSchemas } from "./schema.mjs";
import { NormaliseError } from "./normalise.mjs";
import { getSource, SOURCES } from "./sources/index.mjs";
import { DEFAULT_TOLERANCE_SECONDS } from "./signatures.mjs";

const refused = (stage, code, reason, errors) => ({ status: "refused", stage, code, reason, ...(errors ? { errors } : {}) });

/**
 * @param webhook  { source, receivedAt, headers, body } with body the raw string.
 * @param options  { secrets, toleranceSeconds, now } where `now` (ms) is the
 *                 moment the replay window is measured from.
 * @returns        { status: "event", event } | { status: "ignored", ... } | { status: "refused", stage, code, reason, errors? }
 */
export async function receive(webhook, { secrets, toleranceSeconds = DEFAULT_TOLERANCE_SECONDS, now = Date.now() } = {}) {
  const schemas = await loadSchemas();
  const shape = schemas.validate("webhook", webhook);
  if (!shape.ok) return refused("verify", "bad-webhook", "the webhook record is not valid", shape.errors);
  if (!Object.hasOwn(SOURCES, webhook.source)) return refused("verify", "unknown-source", `unknown source "${webhook.source}"`);
  const source = getSource(webhook.source);

  const check = source.scheme.verify({ headers: webhook.headers, body: webhook.body, secrets, now, toleranceSeconds });
  if (!check.ok) return refused("verify", check.code, check.reason);

  let payload;
  try {
    payload = JSON.parse(webhook.body);
  } catch {
    return refused("normalise", "not-json", "the body is not JSON");
  }
  const input = schemas.validate(source.schema, payload);
  if (!input.ok) return refused("normalise", "bad-payload", `the ${source.label} payload is not valid`, input.errors);

  let result;
  try {
    result = source.normalise(payload);
  } catch (error) {
    if (error instanceof NormaliseError) return refused("normalise", "cannot-normalise", error.message, error.errors);
    throw error;
  }
  if (result.ignored) return { status: "ignored", source: source.name, sourceEvent: result.sourceEvent, reason: result.ignored };

  const event = {
    id: result.request.externalId,
    source: source.name,
    sourceEvent: result.sourceEvent,
    receivedAt: webhook.receivedAt,
    signature: { scheme: source.scheme.name, keyIndex: check.keyIndex, signedAt: check.signedAt },
    request: result.request,
  };
  const out = schemas.validate("event", event);
  if (!out.ok) return refused("normalise", "bad-request", "the normalised request is not valid", out.errors);
  return { status: "event", event };
}
