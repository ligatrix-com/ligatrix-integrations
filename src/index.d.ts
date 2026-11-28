// Types for @ligatrix/integrations, written by hand to match src/index.mjs.

/// <reference types="node" />
import type { Server } from "node:http";

// ---------------------------------------------------------------- the shape

/** The portal's intake request: schemas/intake-request.schema.json. */
export interface IntakeRequest {
  externalId: string;
  source: string;
  type: "purchase" | "refund" | "access" | "support" | "change";
  title: string;
  details?: string;
  requester: { role: string; email?: string };
  amountCents?: number;
  currency?: string;
  occurredAt: string;
}

export type SchemeName = "timestamp-header" | "body-hex" | "timestamp-base64" | "multi-signature";

/** One verified, normalised event: schemas/event.schema.json. */
export interface IntegrationEvent {
  id: string;
  source: string;
  sourceEvent: string;
  receivedAt: string;
  signature: { scheme: SchemeName; keyIndex: number; signedAt: string };
  request: IntakeRequest;
}

/** A webhook as it arrived: schemas/webhook.schema.json. `body` is the raw text that was signed. */
export interface Webhook {
  source: string;
  receivedAt: string;
  headers: Record<string, string>;
  body: string;
  note?: string;
}

/** An entry in the dead-letter queue: schemas/dead-letter.schema.json. */
export interface DeadLetter {
  id: string;
  status: "open" | "resolved";
  stage: "verify" | "normalise" | "deliver";
  reason: string;
  source: string;
  externalId?: string;
  receivedAt: string;
  failedAt: string;
  attempts: number;
  lastStatus?: number;
  webhook?: Webhook;
  bodyOmitted?: { bytes: number; sha256: string };
  event?: IntegrationEvent;
  eventOmitted?: { bytes: number; sha256: string };
  replays: { at: string; outcome: string }[];
  /** Older replays removed to keep only the latest 10. */
  replaysDropped?: number;
}

// ---------------------------------------------------------------- schemas

export interface ValidationError { path: string; message: string }
export interface ValidationResult { ok: boolean; errors: ValidationError[] }

export class SchemaRegistry {
  add(schema: object): void;
  get(id: string): object | undefined;
  ids(): string[];
  resolveAll(): void;
  validate(id: string, value: unknown): ValidationResult;
}

export type SchemaName = "intake-request" | "event" | "webhook" | "dead-letter" | "source-crm" | "source-helpdesk" | "source-payments" | "source-forms";

export const SCHEMA_DIR: string;
export const SCHEMA_FILES: Readonly<Record<SchemaName, string>>;
export function loadSchemas(dir?: string): Promise<{
  registry: SchemaRegistry;
  ids: Record<SchemaName, string>;
  validate(name: SchemaName, value: unknown): ValidationResult;
}>;
export function isDateTime(text: unknown): boolean;

// ---------------------------------------------------------------- signatures

export const DEFAULT_TOLERANCE_SECONDS: number;
export const FAILURE: Readonly<{
  NO_SECRET: "no-secret";
  MISSING_HEADER: "missing-header";
  MALFORMED_HEADER: "malformed-header";
  MISMATCH: "mismatch";
  NO_TIMESTAMP: "no-timestamp";
  TOO_OLD: "too-old";
  FROM_FUTURE: "from-future";
}>;
export type FailureCode = (typeof FAILURE)[keyof typeof FAILURE];

export type VerifyResult =
  | { ok: true; keyIndex: number; signedAt: string }
  | { ok: false; code: FailureCode; reason: string };

export interface VerifyInput {
  headers: Record<string, string | string[] | undefined>;
  body: string | Buffer;
  /** Current secret first; older ones are accepted during a rotation. */
  secrets: string[];
  /** The moment, in ms, the replay window is measured from. */
  now: number;
  toleranceSeconds?: number;
}

export interface SignInput {
  body: string;
  secret: string;
  secrets?: string[];
  timestamp: number;
  id?: string;
}

export interface Scheme {
  name: SchemeName;
  sign(input: SignInput): Record<string, string>;
  verify(input: VerifyInput): VerifyResult;
}

export function timestampHeader(header: string): Scheme;
export function bodyHex(header: string, timestampField: string): Scheme;
export function timestampBase64(timestampHeader: string, signatureHeader: string): Scheme;
export function multiSignature(headers: { id: string; timestamp: string; signature: string }): Scheme;

export function hmac(algorithm: string, secret: string | Buffer, ...parts: (string | Buffer)[]): Buffer;
export function safeEqual(a: Buffer, b: Buffer): boolean;
export function decodeHex(text: string): Buffer | null;
export function decodeBase64(text: string): Buffer | null;
export function checkWindow(signedAtSeconds: number, nowMs: number, toleranceSeconds?: number): null | { code: FailureCode; reason: string };

// ---------------------------------------------------------------- sources

export interface Source {
  name: string;
  label: string;
  schema: SchemaName;
  scheme: Scheme;
  normalise(payload: unknown): { sourceEvent: string; request: IntakeRequest } | { sourceEvent: string; ignored: string };
}

export const SOURCES: Readonly<{ crm: Source; helpdesk: Source; payments: Source; forms: Source }>;
export function getSource(name: string): Source;

export class NormaliseError extends Error {}
export function toCents(text: string): number;
export function title(text: string): string;
export function details(text: string | undefined): string | undefined;
export function idPart(text: string): string;

export type ReceiveResult =
  | { status: "event"; event: IntegrationEvent }
  | { status: "ignored"; source: string; sourceEvent: string; reason: string }
  | { status: "refused"; stage: "verify" | "normalise"; code: string; reason: string; errors?: ValidationError[] };

export function receive(webhook: unknown, options: { secrets: string[]; toleranceSeconds?: number; now?: number }): Promise<ReceiveResult>;

// ---------------------------------------------------------------- store

export const DEFAULT_LEASE_MS: number;
export function writeJsonAtomic(path: string, value: unknown): Promise<void>;
export function readJson<T>(path: string, fallback: T): Promise<T>;
export function withLock<T>(path: string, fn: () => Promise<T>): Promise<T>;

export interface KeyEntry {
  state: "pending" | "delivered";
  reservedAt: string;
  deliveredAt?: string;
  requestId?: string;
  duplicateAtPortal?: boolean;
}

export class IdempotencyStore {
  constructor(dir: string, options?: { leaseMs?: number });
  reserve(key: string, now?: Date): Promise<{ reserved: true } | { reserved: false; entry: KeyEntry }>;
  complete(key: string, result?: { requestId?: string; duplicateAtPortal?: boolean; now?: Date }): Promise<KeyEntry>;
  release(key: string): Promise<void>;
  get(key: string): Promise<KeyEntry | undefined>;
  all(): Promise<Record<string, KeyEntry>>;
}

export const DEAD_LETTER_MAX_ENTRIES: number;
export const DEAD_LETTER_MAX_REPLAYS: number;
export const DEAD_LETTER_MAX_OUTCOME: number;
export const DEAD_LETTER_MAX_ENTRY_BYTES: number;
export const DEAD_LETTER_MAX_BODY_BYTES: number;
export const DEAD_LETTER_MAX_REASON: number;

export class DeadLetterQueue {
  constructor(dir: string, options?: { maxEntries?: number });
  add(fields: Omit<DeadLetter, "id" | "status" | "replays">): Promise<DeadLetter>;
  list(options?: { all?: boolean }): Promise<DeadLetter[]>;
  get(id: string): Promise<DeadLetter | undefined>;
  recordReplay(id: string, replay: { at?: Date; outcome: string; resolved?: boolean }): Promise<DeadLetter>;
}

// ---------------------------------------------------------------- delivery

export interface Clock { now(): number; sleep(ms: number): Promise<void> }
export interface RetryPolicy { maxAttempts: number; baseDelayMs: number; maxDelayMs: number; timeoutMs: number }

export const RETRY_DEFAULTS: Readonly<RetryPolicy>;
export const systemClock: Clock;
export function classify(status: number): "delivered" | "retry" | "final";
export function backoffDelay(attempt: number, policy?: Partial<RetryPolicy>, random?: () => number): number;
export function retryAfterMs(value: string | null | undefined, now?: number): number | undefined;
export function intakeUrl(base: string): string;

export interface Attempt { attempt: number; status?: number; error?: string; waitMs?: number }
export type DeliverResult =
  | { ok: true; requestId?: string; duplicate: boolean; attempts: number; lastStatus: number; history: Attempt[] }
  | { ok: false; final: boolean; attempts: number; lastStatus?: number; reason: string; history: Attempt[] };

export function deliver(request: IntakeRequest, options: {
  url: string;
  token: string;
  fetch?: typeof globalThis.fetch;
  clock?: Clock;
  random?: () => number;
  retry?: Partial<RetryPolicy>;
}): Promise<DeliverResult>;

// ---------------------------------------------------------------- pipeline

export type Outcome =
  | { result: "delivered"; externalId: string; requestId?: string; duplicateAtPortal: boolean; attempts: number; history: Attempt[]; type: IntakeRequest["type"]; source: string }
  | { result: "duplicate"; externalId: string; requestId?: string; state: KeyEntry["state"]; type: IntakeRequest["type"]; source: string }
  | { result: "ignored"; source: string; sourceEvent: string; reason: string }
  | { result: "dead-lettered"; stage: DeadLetter["stage"]; reason: string; deadLetterId: string; source: string; [extra: string]: unknown };

export interface ReplayResult {
  result: "delivered" | "duplicate" | "ignored" | "refused" | "failed" | "missing" | "already-resolved";
  deadLetterId: string;
  resolved?: boolean;
  summary?: string;
  [extra: string]: unknown;
}

export interface Pipeline {
  handle(webhook: unknown, options?: { windowFrom?: number }): Promise<Outcome>;
  replay(id: string): Promise<ReplayResult>;
  keys: IdempotencyStore;
  deadLetters: DeadLetterQueue;
}

export function createPipeline(options: {
  storeDir: string;
  sources?: Record<string, { secrets: string[]; toleranceSeconds?: number }>;
  portal?: { url?: string; token?: string };
  retry?: Partial<RetryPolicy>;
  fetch?: typeof globalThis.fetch;
  clock?: Clock;
  random?: () => number;
  leaseMs?: number;
  deadLetterMaxEntries?: number;
  deadLetterMaxBodyBytes?: number;
}): Pipeline;

export function createWebhookServer(options: { pipeline: Pipeline; clock?: Pick<Clock, "now">; maxBytes?: number; onOutcome?: (outcome: Outcome) => void }): Server;

export interface Receiver {
  server: Server;
  requests: { id: string; status: string; request: IntakeRequest }[];
  log: { method: string; key?: string; status: number }[];
  listen(port?: number, host?: string): Promise<string>;
  close(): Promise<void>;
}
export function createReceiver(options: { token: string; failures?: Record<string, number> }): Receiver;
export function tokenMatches(presented: unknown, expected: string): boolean;

// ---------------------------------------------------------------- config and CLI

export interface Config {
  file?: string;
  storeDir: string;
  portal: { url?: string; token?: string };
  delivery: RetryPolicy;
  sources: Record<string, { secrets: string[]; toleranceSeconds: number }>;
}
export function loadConfig(options?: { cwd?: string; env?: Record<string, string | undefined>; file?: string }): Promise<Config>;
export function parseConfig(raw: unknown, where?: string): Omit<Config, "file" | "storeDir"> & { store?: string };

export const EXIT: Readonly<{ OK: 0; FAILED: 1; USAGE: 2 }>;
export function run(args: string[], io?: {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdout?: { write(text: string): unknown; isTTY?: boolean };
  stderr?: { write(text: string): unknown };
  clock?: Clock;
  fetch?: typeof globalThis.fetch;
  random?: () => number;
  stop?: Promise<unknown>;
}): Promise<number>;
