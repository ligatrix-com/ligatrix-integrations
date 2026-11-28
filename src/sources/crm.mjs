// A CRM: a won deal becomes a purchase request, a contact asking for access
// to the ordering portal becomes an access request.
// Signature: one crm-signature header, t=<seconds>,v1=<hex>.

import { compact, details, fromUnix, idPart, requester, title, toCents } from "../normalise.mjs";
import { timestampHeader } from "../signatures.mjs";

export const crm = {
  name: "crm",
  label: "CRM",
  schema: "source-crm",
  scheme: timestampHeader("crm-signature"),
  normalise(payload) {
    const base = { externalId: `crm:${idPart(payload.id)}`, source: "crm", occurredAt: fromUnix(payload.createdAt) };
    if (payload.type === "deal.won") {
      const { deal, owner } = payload.data;
      return {
        sourceEvent: payload.type,
        request: compact({
          ...base,
          type: "purchase",
          title: title(`Order to fulfil for won deal ${deal.id}: ${deal.name}`),
          details: details(deal.notes),
          requester: requester(owner.role, owner.email),
          amountCents: toCents(deal.amount),
          currency: deal.currency,
        }),
      };
    }
    if (payload.type === "contact.access_requested") {
      const { contact, access } = payload.data;
      return {
        sourceEvent: payload.type,
        request: compact({
          ...base,
          type: "access",
          title: title(`Access to ${access} for ${contact.role}, ${contact.account}`),
          details: details(`CRM contact ${contact.id} asked for access.`),
          requester: requester(contact.role, contact.email),
        }),
      };
    }
    return { sourceEvent: payload.type, ignored: `the ${payload.type} event does not become a request` };
  },
};
