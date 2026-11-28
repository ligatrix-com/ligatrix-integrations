// A payment provider: a refund asked for at checkout becomes a refund
// request, an opened dispute becomes a support request with its amount.
// Signature: webhook-id, webhook-timestamp and webhook-signature with one
// v1,<base64> entry per key the sender holds.

import { compact, details, fromUnix, idPart, requester, title } from "../normalise.mjs";
import { multiSignature } from "../signatures.mjs";

const EVENTS = {
  "refund.requested": { type: "refund", what: "Refund requested" },
  "dispute.opened": { type: "support", what: "Payment disputed" },
};

export const payments = {
  name: "payments",
  label: "Payment provider",
  schema: "source-payments",
  scheme: multiSignature({ id: "webhook-id", timestamp: "webhook-timestamp", signature: "webhook-signature" }),
  normalise(payload) {
    const known = EVENTS[payload.type];
    if (!known) return { sourceEvent: payload.type, ignored: `the ${payload.type} event does not become a request` };
    const object = payload.data.object;
    const order = object.order ? ` on order ${object.order}` : "";
    return {
      sourceEvent: payload.type,
      request: compact({
        externalId: `payments:${idPart(payload.id)}`,
        source: "payments",
        type: known.type,
        title: title(`${known.what}${order} (${object.id})`),
        details: details(object.reason),
        requester: requester("Customer (via the payment provider)", object.customerEmail),
        amountCents: object.amount,
        currency: object.currency.toUpperCase(),
        occurredAt: fromUnix(payload.created),
      }),
    };
  },
};
