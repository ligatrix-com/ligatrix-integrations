// A helpdesk: a new ticket becomes a support request, or a refund request
// when the ticket is filed as a refund.
// Signature: x-helpdesk-signature: sha256=<hex> over the body alone; the
// replay window reads sentAt from inside the signed body.

import { compact, details, idPart, requester, title } from "../normalise.mjs";
import { bodyHex } from "../signatures.mjs";

export const helpdesk = {
  name: "helpdesk",
  label: "Helpdesk",
  schema: "source-helpdesk",
  scheme: bodyHex("x-helpdesk-signature", "sentAt"),
  normalise(payload) {
    if (payload.event !== "ticket.created") {
      return { sourceEvent: payload.event, ignored: `the ${payload.event} event does not become a request` };
    }
    const { ticket } = payload;
    const refund = ticket.category === "refund";
    return {
      sourceEvent: payload.event,
      request: compact({
        externalId: `helpdesk:${idPart(payload.id)}`,
        source: "helpdesk",
        type: refund ? "refund" : "support",
        title: title(`Ticket ${ticket.number}: ${ticket.subject}`),
        details: details(ticket.description),
        requester: requester(ticket.requester.role, ticket.requester.email),
        amountCents: refund ? ticket.refundCents : undefined,
        currency: refund && ticket.refundCents !== undefined ? ticket.currency ?? "USD" : undefined,
        occurredAt: ticket.createdAt,
      }),
    };
  },
};
