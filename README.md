# ligatrix-integrations

Webhooks, CRM and helpdesk events in one validated shape: signed, deduped and retried.

![CI](https://github.com/ligatrix-com/ligatrix-integrations/actions/workflows/ci.yml/badge.svg)

![Signed webhooks from four sources, delivered once each, and the commands that show it](docs/integrations.svg)

## Why

A company's requests start in other people's software. A deal is won in the CRM, a customer opens a ticket in the
helpdesk, the payment provider reports a refund, someone fills in a form. Each of them calls a webhook, each signs it its
own way, each sends some events twice, and each one's events stop arriving the day the portal is down for a minute.

When that glue is written in a hurry, the same three failures follow: a forged or replayed call is trusted, a resent event
becomes a second order, and an event that met an outage is lost without anyone knowing. This package is the glue, written
so that none of the three can happen quietly:

- **Signed.** Every webhook is checked against its source's own signature scheme before its body is parsed, over the exact
  bytes that were sent, with a replay window in both directions and the previous key still accepted during a key rotation.
- **Deduped.** Every event becomes one intake request with an idempotency key, `<source>:<id>`. A key that was delivered
  once is never delivered again, whether the copy arrives a second later, a day later or at the same moment.
- **Retried, or kept.** Delivery retries outages and rate limits with backoff and jitter. What cannot be delivered, or
  should not be trusted, goes to a dead-letter queue with the reason, and can be listed and replayed from the command line.

Whatever the source, the portal sees one shape: the intake request published in [`schemas/`](schemas/).

## Quick start

Node.js 20 or later; nothing to install.

```sh
git clone https://github.com/ligatrix-com/ligatrix-integrations.git && cd ligatrix-integrations
npm test
npm run example
```

`npm run example` starts the in-repo intake receiver and replays eight signed webhooks from four sources into it. By
default it delivers to that receiver and to nothing outside the process. It exits 1 if any step does not do what it
should.

## Sources and their signatures

| Source | Events that become requests | Signature scheme |
| --- | --- | --- |
| `crm` (a CRM) | `deal.won` → purchase, `contact.access_requested` → access | `crm-signature: t=<seconds>,v1=<hex>`, HMAC-SHA256 over `<t>.<body>`; several `v1` values allowed |
| `helpdesk` (a helpdesk) | `ticket.created` → support, or refund for a refund ticket | `x-helpdesk-signature: sha256=<hex>`, HMAC-SHA256 over the body alone; the window is read from `sentAt` inside the signed body |
| `payments` (a payment provider) | `refund.requested` → refund, `dispute.opened` → support | `webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64> v1,<base64>`, HMAC-SHA256 over `<id>.<timestamp>.<body>`; one signature per key the sender holds |
| `forms` (a form tool) | five known forms → purchase, refund, access, support, change | `x-forms-timestamp` and `x-forms-signature: <base64>`, HMAC-SHA256 over `<timestamp>.<body>` |

Every other event type is verified, then ignored with a reason, never refused. Each source's payload is checked against
its own schema in [`schemas/sources/`](schemas/sources/) before it is normalised.

## Usage

### `integrations replay <file | dir>... [--json]`

Runs recorded webhooks through the whole path: verify, normalise, dedupe, deliver. A folder is read in name order, its
`*.webhook.json` files only. It exits 1 if any webhook was dead-lettered.

```text
$ integrations replay webhooks
  ✓ crm:evt-7731        purchase delivered as REQ-0001
  - helpdesk:hd-90311   support  duplicate dropped, already REQ-0003
  ✓ payments:pevt-883   refund   delivered as REQ-0004 (retried after 503)
  ✗ forms               refused  signature does not match -> DLQ-0001
  · crm                 ignored  contact.updated is not used
```

### `integrations listen [--port 8787] [--host 127.0.0.1]`

Receives live webhooks on `POST /webhooks/<source>` and answers each sender:

| Status | When |
| --- | --- |
| `200` | Delivered, a duplicate dropped, an event type that is not used, or a delivery that failed and is now in the dead-letter queue (ours to replay, so the sender should not keep resending it) |
| `401` | The signature or its timestamp was refused; the webhook is kept in the dead-letter queue |
| `400` | The payload verified but cannot become a request; kept in the dead-letter queue |
| `404`, `405`, `413` | An unknown path or source, another method, a body over 1 MB. A body still arriving at 2 MB is not read further: the connection is closed after the 413, and the sender may see it reset instead |

`GET /health` answers 200. A live webhook's replay window is measured from the moment it arrived.

**Two caps keep the dead-letter queue small.** An entry keeps the webhook for replay only when the webhook, as the JSON
written to the file, is at most 64 KiB (`DEAD_LETTER_MAX_BODY_BYTES`, set with `deadLetterMaxBodyBytes` or
`--dead-letter-max-body-bytes`). The measure is the stored form, not the raw body: a control character is written as six
bytes, so a 64 KiB body of them is over the cap. A larger webhook is not stored: the entry records `bodyOmitted` with the
body's size in bytes and its SHA-256, so it can be matched to the sender's own log, and it cannot be replayed. The queue holds
at most 1,000 entries (`DEAD_LETTER_MAX_ENTRIES`, set with `deadLetterMaxEntries` or `--dead-letter-max-entries`). Past that,
the oldest resolved entries are removed first, then the oldest open ones, and the file's `dropped` count says how many
went. Both flags work on `replay`, `listen` and `dlq`. Nothing else in an entry grows with what is sent: its reason is cut
to 500 characters (`DEAD_LETTER_MAX_REASON`), a recorded `receivedAt` is kept only when it is a date of at most 35
characters, a date's fraction of a second has at most nine digits, and each replay keeps at most 500 characters of what
happened, with only the latest 10 replays kept (the entry's `replaysDropped` counts the rest). Whatever is in it, an entry
is measured as written when it is added: past 68 KiB (`DEAD_LETTER_MAX_ENTRY_BYTES`) its webhook or event is replaced by
its size and SHA-256 (`bodyOmitted`, `eventOmitted`), and such an entry is refused on replay instead of sent half. At the
defaults an entry is therefore at most 100 KiB as written, its replays included, and the file stays near 100 MB at its
largest; the tests build that largest entry and fill the queue, and check both in bytes. An entry for a failed delivery
holds the normalised event instead of the webhook.

### `integrations dlq list [--all] [--json]`, `dlq show <id>`, `dlq replay <id>... | --all`

```text
$ integrations dlq list
DLQ-0001  open  verify    forms     signature does not match
1 open entry in the dead-letter queue
```

`replay` tries an entry again with the current secrets and the current portal. A webhook refused at verify or normalise is
checked again from the start, its window measured from when it was first received, so adding a rotated key and replaying
recovers it. One that failed delivery is delivered again. Success marks the entry resolved; every attempt is recorded on the
entry either way.

### `integrations verify`, `sign`, `validate`, `schemas`

- `verify <file | dir>...` checks signatures and prints the requests, and delivers nothing.
- `sign <payload.json> --source <name> [--at <time>]` signs a payload as that source would and prints the webhook record,
  for fixtures and for testing a receiver.
- `validate <file.json> --schema <name>` checks a file against one of the published schemas.
- `schemas` lists them with their `$id`.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Every webhook delivered, dropped as a duplicate or ignored; or the command succeeded |
| `1` | Something was dead-lettered, refused or failed |
| `2` | Wrong usage: unknown command or option, missing argument |

Colour is used only on a terminal; `NO_COLOR` turns it off and `FORCE_COLOR=1` turns it on in a pipe.

### From code

```js
import { createPipeline } from "@ligatrix/integrations";

const pipeline = createPipeline({
  storeDir: "var/integrations",
  sources: { crm: { secrets: [process.env.CRM_SECRET] } },
  portal: { url: "https://portal.example", token: process.env.PORTAL_INTAKE_TOKEN },
});

// In your own HTTP handler, with the raw body as text:
const outcome = await pipeline.handle({ source: "crm", receivedAt: new Date().toISOString(), headers, body });
// outcome.result: "delivered" | "duplicate" | "ignored" | "dead-lettered"
```

The pieces are exported on their own too: `receive` (verify and normalise, no side effects), the four signature schemes,
`deliver`, `IdempotencyStore`, `DeadLetterQueue`, `createReceiver` and `loadSchemas`. Types are in `src/index.d.ts`.

## Configuration

An optional `integrations.config.json` in the working folder, then the environment on top of it:

```json
{
  "store": "var/integrations",
  "portal": { "url": "https://portal.example" },
  "delivery": { "maxAttempts": 5, "baseDelayMs": 500, "maxDelayMs": 30000, "timeoutMs": 10000 },
  "sources": {
    "crm": { "secrets": ["<current>", "<previous>"], "toleranceSeconds": 300 }
  }
}
```

| Variable | Meaning |
| --- | --- |
| `PORTAL_URL` | The portal's base address; requests go to `<PORTAL_URL>/api/requests` |
| `PORTAL_INTAKE_TOKEN` | The bearer token. Read from the environment only: a token in the file is refused |
| `INTEGRATIONS_STORE` | The folder holding `idempotency.json` and `dead-letter.json` |
| `INTEGRATIONS_SECRETS_<SOURCE>` | `current,previous` secrets for one source, e.g. `INTEGRATIONS_SECRETS_CRM` |

The first secret is the current one; any later one is still accepted, which is how a key is rotated without dropping a
webhook. An unknown setting, an unknown source, a secret under 8 characters or a number out of range is refused at start.

## The example

[`examples/corvane-webhooks/`](examples/corvane-webhooks/) holds eight webhooks recorded from the systems of Corvane
Supply Co., a fictional distributor used in this demo; every record is labelled as demo data. They come from a CRM, a
helpdesk, a payment provider and a form tool, one scheme each, and the folder's README says what each one is there to show.

`npm run example`, by default, starts the in-repo intake receiver ([`src/receiver.mjs`](src/receiver.mjs)), which
implements the portal's intake API exactly: bearer token, `Idempotency-Key` equal to the `externalId`, `201` for a new
request, `200` with `duplicate: true` for a key seen before, `400` with JSON Pointer errors, `401` for a wrong token. It
is told to answer `503` once for the payment provider's refund. The run then shows:

- five webhooks delivered, one of them on a retry after the 503;
- the helpdesk ticket sent a second time, dropped as a duplicate;
- an event type that is not used, ignored;
- a form submission whose amount was changed after it was signed, refused and sent to the dead-letter queue, which
  `dlq list` shows and `dlq replay` still refuses.

With `PORTAL_URL` and `PORTAL_INTAKE_TOKEN` both set, the example delivers to that portal instead and starts no receiver;
the checks that depend on the receiver's forced 503 are left out.

## Design notes

- **The signature is checked over the bytes that were sent.** The body is never parsed and serialised again before it is
  verified, so a change in spacing, key order or number format cannot make a forged body pass or a real one fail.
- **Constant-time, after strict decoding.** Hex must be whole bytes and base64 canonical and padded, or the header is
  refused as malformed. A decoded value of the wrong length simply does not match. Every comparison of equal lengths is
  `crypto.timingSafeEqual`, and every secret is compared with every signature offered, so the time taken does not tell
  which key matched.
- **The window has two sides.** Too old is a replay; too far in the future is a forged timestamp. A recorded webhook is
  measured from its own `receivedAt`, so a dead-letter entry can still be replayed months later; a live one, from arrival.
- **Two locks on the same door.** The store reserves an idempotency key before delivery and marks it delivered after, so
  copies arriving together go out once. The portal dedupes on the same `Idempotency-Key`, so a crash between the portal's
  answer and our write still writes nothing twice. A reservation left by a process that died expires after its lease.
- **The contract decides what is retried.** 5xx, 429 and network errors are retried with exponential backoff and equal
  jitter (each wait between half and the whole of the step), honouring `Retry-After` up to the cap; any other 4xx is final.
  The clock, the random source and `fetch` are injected, so the tests run the whole retry schedule in milliseconds.
- **Files, not a database.** The idempotency keys and the dead-letter queue are JSON files written through a lock file,
  a temporary file, `fsync` and a rename, so a reader never sees half a file and four processes writing at once lose
  nothing.
- **A validator that refuses what it does not know.** The JSON Schema checker implements the keywords these schemas use
  and refuses any other keyword, format or type, rather than letting a rule it ignores pass silently.
- **Money in integer cents, by string arithmetic.** `"1,240.50"` becomes `124050` without passing through a floating-point
  number.

## Testing

```sh
npm test
npm run lint
```

192 tests on `node:test`: for each of the four sources, a fresh signature, the edge of the window, too old, from the future,
a tampered body, a wrong secret, a rotated key, a missing header and header names in any case; malformed headers per scheme;
the schemas and the byte-for-byte copy of the intake schema; the atomic store across four processes; delivery and retry
under a fake clock (503, 429 with `Retry-After`, network errors, a timeout, every final 4xx, exhausted attempts); the receiver
against the intake contract; the pipeline end to end, including ten copies at once delivered exactly once and a
dead-letter entry recovered after a key is added; the listener, including a body that keeps coming past twice the limit
and is cut off; the CLI in-process and as a real process; and the recorded
example. CI runs the tests, the lint and `npm run example` on Node.js 20 and 22.

## Part of six

One example company, Corvane Supply Co., runs through six systems that work together:
[handover](https://github.com/ligatrix-com/ligatrix-handover) ·
[ledger](https://github.com/ligatrix-com/ligatrix-ledger) ·
[invoicing](https://github.com/ligatrix-com/ligatrix-invoicing) ·
[portal](https://github.com/ligatrix-com/ligatrix-portal) ·
[integrations](https://github.com/ligatrix-com/ligatrix-integrations) ·
[infra](https://github.com/ligatrix-com/ligatrix-infra).

## Versioning and support

Releases follow [Semantic Versioning](https://semver.org). While the version is 0.x, a minor release may change the
command-line output or the programmatic API; every change is listed in the [changelog](CHANGELOG.md). The schemas carry
their `$id`, and a change to the shape of an event or of the intake request is a change to the schema first. The latest
0.2.x release is supported; report security problems as described in [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE), Copyright (c) 2026 Ligatrix LLC.

---
Built and maintained by the [Ligatrix](https://ligatrix.com) team. We build systems like this for companies: [book a call](https://ligatrix.com/contact/sales).
