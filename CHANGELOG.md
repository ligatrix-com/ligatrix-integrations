# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.6] - 2026-11-28

### Fixed

- A signed webhook could still make a dead-letter entry of about 1 MB: a date with a fraction of any length was accepted,
  copied into the request, and kept whole when delivery failed. A date's fraction of a second now has at most nine
  digits. And every entry is now measured as written when it is added: past 68 KiB (`DEAD_LETTER_MAX_ENTRY_BYTES`) its
  webhook or event is replaced by its size and SHA-256 (`bodyOmitted`, `eventOmitted`), so no field, however it got
  there, can make an entry large. Such an entry is refused on replay instead of sent half.

## [0.2.5] - 2026-11-28

### Fixed

- Three ways a dead-letter entry could still grow with what was sent are closed: a replay kept the portal's whole
  answer in its outcome, an entry kept every replay ever made, and a recorded webhook's `receivedAt` was copied whole
  into the entry. Each replay now keeps at most 500 characters of its outcome, an entry keeps its latest 10 replays
  (`replaysDropped` counts the rest), and a `receivedAt` is kept only when it is a date of at most 35 characters. The
  webhook, event and dead-letter schemas say the same. The README states the largest entry (100 KiB as written) and a
  test builds it.
- Each guard added in 0.2.4 and here now has its own test, which fails when that guard alone is removed.

## [0.2.4] - 2026-11-28

### Fixed

- A signed webhook with a very long amount was refused with a reason that quoted the whole amount, and the dead-letter
  entry kept that reason: about 1 MB an entry, past what the README states. The reason an entry keeps is now cut to 500
  characters (`DEAD_LETTER_MAX_REASON`), an amount is quoted to at most 32 characters, and the forms schema limits the
  amount to 24 characters. The README states the largest entry and file exactly.

## [0.2.3] - 2026-11-28

### Fixed

- The dead-letter cap measured a webhook as compact JSON, but the file was written indented, so a webhook of many short
  headers just under the cap was stored about a fifth larger: 1,000 of them made a file near 78 MB, not the 64 MB the
  README states. The state files are now written as compact JSON, the form the cap measures, and a test fills the queue
  with such webhooks and checks the file's size in bytes.

## [0.2.2] - 2026-11-28

### Fixed

- The dead-letter body cap measured raw bytes, but a webhook is stored as escaped JSON: a 64 KiB body of control
  characters was written as 393,663 bytes. The cap now measures the JSON written for the webhook, so the file's size
  follows from it; past the cap the entry keeps the body's size and SHA-256 only. Tests for control characters, lone
  surrogates and multi-byte text added.

### Added

- `--dead-letter-max-body-bytes` and `--dead-letter-max-entries` on `replay`, `listen` and `dlq`.

## [0.2.1] - 2026-11-28

### Fixed

- Webhooks refused for a bad signature were stored in the dead-letter queue with no limit. A body over 64 KiB is now
  kept as its size and SHA-256 only (`bodyOmitted`), and the queue holds at most 1,000 entries, dropping resolved
  entries first and then the oldest, with a `dropped` count. Both caps can be set on `createPipeline`. Tests added.

## [0.2.0] - 2026-11-28

### Fixed

- The listener and the intake receiver no longer read an over-limit body to its end. They read on, dropping the bytes,
  for as many bytes again as the limit, so a sender a little over still gets its answer; past twice the limit they
  answer, stop reading and close the connection, so a sender cannot hold one open by streaming without end. A test
  streams 64 MB at each (173 tests, from 171).
- The README says a signature is checked before the body is parsed, not before it is read, and CONTRIBUTING uses English
  quotation marks.

### Added

- A "Part of six" section in the README, linking the other five systems that share the Corvane example.

## [0.1.0] - 2026-11-28

### Added

- One validated event shape, published as JSON Schemas in `schemas/`: the event, the webhook record, the dead-letter
  entry, one payload schema per source, and the portal's intake request, byte-identical to the contract's copy.
- A JSON Schema validator for the keywords these schemas use, which refuses any keyword, format or type it does not
  implement.
- Signature checks for four sources, one scheme each: a timestamped header with a version prefix (a CRM), HMAC over the
  body alone with the time read from the signed body (a helpdesk), several base64 signatures over an id, a timestamp and
  the body (a payment provider), and a base64 signature over a timestamp and the body (a form tool). Each has a replay
  window in both directions and accepts the previous key during a rotation; every comparison is constant-time.
- Normalisers from each source's payload to an intake request, with money in integer cents by string arithmetic.
- An idempotency store and a dead-letter queue on JSON files written atomically under a lock file, safe across processes.
- Delivery to the portal's intake API with the `Idempotency-Key` header, retrying 5xx, 429 and network errors with
  exponential backoff and jitter and honouring `Retry-After`; any other 4xx is final. The clock, the random source and
  `fetch` can be injected.
- `integrations replay`, `listen`, `verify`, `dlq list | show | replay`, `sign`, `validate` and `schemas`.
- An intake receiver that implements the portal's intake API, for the example and the tests.
- `examples/corvane-webhooks`: eight signed webhooks for a fictional distributor, and `npm run example`, which replays them
  end to end into the receiver (or a real portal with `PORTAL_URL` and `PORTAL_INTAKE_TOKEN`), run in CI.
- Hand-written types in `src/index.d.ts`.

[0.2.0]: https://github.com/ligatrix-com/ligatrix-integrations/releases/tag/v0.2.0
[0.1.0]: https://github.com/ligatrix-com/ligatrix-integrations/releases/tag/v0.1.0
