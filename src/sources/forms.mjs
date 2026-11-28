// A form tool: each known form becomes its request type. A form this package
// does not know is ignored, not refused.
// Signature: x-forms-timestamp and x-forms-signature, base64 of
// HMAC-SHA256 over <seconds>.<body>.

import { compact, details, idPart, requester, title, toCents } from "../normalise.mjs";
import { timestampBase64 } from "../signatures.mjs";

export const FORMS = Object.freeze({
  "purchase-request": "purchase",
  "refund-request": "refund",
  "access-request": "access",
  "support-request": "support",
  "change-request": "change",
});

export const forms = {
  name: "forms",
  label: "Form tool",
  schema: "source-forms",
  scheme: timestampBase64("x-forms-timestamp", "x-forms-signature"),
  normalise(payload) {
    const type = Object.hasOwn(FORMS, payload.formId) ? FORMS[payload.formId] : undefined;
    if (!type) return { sourceEvent: `form.${payload.formId}`, ignored: `the form ${payload.formId} does not become a request` };
    const a = payload.answers;
    const money = a.amount !== undefined;
    return {
      sourceEvent: `form.${payload.formId}`,
      request: compact({
        externalId: `forms:${idPart(payload.submissionId)}`,
        source: "forms",
        type,
        title: title(a.summary),
        details: details(a.details),
        requester: requester(a.role, a.email),
        amountCents: money ? toCents(a.amount) : undefined,
        currency: money ? a.currency ?? "USD" : undefined,
        occurredAt: payload.submittedAt,
      }),
    };
  },
};
