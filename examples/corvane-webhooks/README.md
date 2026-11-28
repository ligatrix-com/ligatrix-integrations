# Corvane webhooks (demo data)

Corvane Supply Co. is a fictional distributor used in this demo. Every record here is invented: the deals, tickets,
refunds, form answers, roles and `.example` addresses.

`npm run example` replays the files in `webhooks/` in name order, through the whole pipeline, into a portal intake API.

| File | Source and scheme | What happens |
| --- | --- | --- |
| `01-crm-deal-won` | CRM, `crm-signature: t=…,v1=…` | A won deal becomes a purchase request of $18,450.00 |
| `02-crm-access-requested` | CRM, signed with the previous key | Accepted during the key rotation (key 1); an access request |
| `03-helpdesk-ticket-created` | Helpdesk, `sha256=` over the body | A damaged pallet becomes a support request |
| `04-helpdesk-ticket-resent` | Helpdesk, the same bytes again | Dropped as a duplicate: its key was already delivered |
| `05-payments-refund-requested` | Payment provider, two `v1,` signatures | A refund request of $129.00; the receiver answers 503 once, so it is retried |
| `06-forms-change-request` | Form tool, base64 over timestamp and body | A change request for the delivery window |
| `07-forms-purchase-request-altered` | Form tool | The amount was changed after signing: refused, sent to the dead-letter queue |
| `08-crm-contact-updated` | CRM | Verified, then ignored: that event type does not become a request |

`payloads/` holds the same payloads, readable. The webhooks were made from them with `integrations sign`, for example:

```sh
integrations sign payloads/06-forms-change-request.json --source forms --at 2026-11-24T10:02:42Z
```

`integrations.config.json` holds demo secrets, labelled as such. Real secrets belong in `INTEGRATIONS_SECRETS_<SOURCE>`.
Each recorded webhook keeps its `receivedAt`, and its replay window is measured from that moment, so the example passes on
any later date. A live webhook received by `integrations listen` is measured against the real clock.
