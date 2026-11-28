// Programmatic entry point: the pieces of the pipeline, for teams that want
// them inside their own service rather than through the CLI.

export { SchemaRegistry, loadSchemas, isDateTime, SCHEMA_DIR, SCHEMA_FILES } from "./schema.mjs";
export {
  FAILURE, DEFAULT_TOLERANCE_SECONDS, hmac, safeEqual, decodeHex, decodeBase64, checkWindow,
  timestampHeader, bodyHex, timestampBase64, multiSignature,
} from "./signatures.mjs";
export { SOURCES, getSource } from "./sources/index.mjs";
export { NormaliseError, toCents, title, details, idPart } from "./normalise.mjs";
export { receive } from "./receive.mjs";
export { IdempotencyStore, DeadLetterQueue, DEAD_LETTER_MAX_ENTRIES, DEAD_LETTER_MAX_REPLAYS, DEAD_LETTER_MAX_OUTCOME, DEAD_LETTER_MAX_ENTRY_BYTES, writeJsonAtomic, readJson, withLock, DEFAULT_LEASE_MS } from "./store.mjs";
export { deliver, classify, backoffDelay, retryAfterMs, intakeUrl, RETRY_DEFAULTS, systemClock } from "./deliver.mjs";
export { createPipeline, DEAD_LETTER_MAX_BODY_BYTES, DEAD_LETTER_MAX_REASON } from "./pipeline.mjs";
export { createReceiver, tokenMatches } from "./receiver.mjs";
export { createWebhookServer } from "./listen.mjs";
export { loadConfig, parseConfig } from "./config.mjs";
export { run, EXIT } from "./cli.mjs";
