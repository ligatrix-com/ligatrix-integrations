// Command-line front end. `run` takes its streams, environment and clock as
// arguments so the whole CLI can be exercised in-process by the tests.

import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { loadConfig, secretsVariable } from "./config.mjs";
import { systemClock } from "./deliver.mjs";
import { painter, plural, useColour } from "./format.mjs";
import { createWebhookServer } from "./listen.mjs";
import { createPipeline } from "./pipeline.mjs";
import { receive } from "./receive.mjs";
import { loadSchemas, SCHEMA_FILES } from "./schema.mjs";
import { SOURCES } from "./sources/index.mjs";

export const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 2 });

const VERSION = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;

const HELP = {
  main: `integrations: turn signed webhooks into intake requests and deliver them

Usage:
  integrations <command> [options]

Commands:
  replay <file | dir>...       verify, normalise, dedupe and deliver recorded webhooks
  listen                       receive live webhooks on POST /webhooks/<source>
  verify <file | dir>...       check signatures and show the requests, deliver nothing
  dlq list | show | replay     inspect and replay the dead-letter queue
  sign <payload.json>          sign a payload as a source would, print the webhook
  validate <file.json>         check a JSON file against one of the schemas
  schemas                      list the published schemas
  help [command]               show help for a command

Options:
  -h, --help       show help
  -v, --version    print the version

Configuration: integrations.config.json, PORTAL_URL, PORTAL_INTAKE_TOKEN,
INTEGRATIONS_STORE and INTEGRATIONS_SECRETS_<SOURCE>; see the README.

Exit codes: 0 success, 1 something was refused or failed, 2 wrong usage.`,
  replay: `Usage: integrations replay <file | dir>... [--config <file>] [--store <dir>] [--portal <url>] [--json]

Runs recorded webhooks (*.webhook.json, read from each folder in name order)
through the whole pipeline: signature check, payload check, normalising,
dedupe on the idempotency key, delivery with retries. Each one's replay
window is measured from its receivedAt, the moment it was recorded.
What cannot be delivered goes to the dead-letter queue.

The token is read from PORTAL_INTAKE_TOKEN. Exits 1 if anything was
dead-lettered.

Options:
  --config <file>   the configuration file (default: integrations.config.json)
  --store <dir>     the store folder (default: var/integrations)
  --portal <url>    the portal's base address (default: PORTAL_URL)
  --dead-letter-max-body-bytes <n>   the most JSON bytes of a webhook the dead-letter queue keeps whole (default 65536)
  --dead-letter-max-entries <n>      the most entries it keeps (default 1000)
  --json            print each outcome as JSON`,
  listen: `Usage: integrations listen [--port <n>] [--host <addr>] [--config <file>] [--store <dir>] [--portal <url>]

Receives webhooks on POST /webhooks/<source> (crm, helpdesk, payments, forms)
and runs each through the pipeline, measuring its replay window from the
moment it arrived. GET /health answers 200. Stops on Ctrl-C.

Options:
  --port <n>        the port (default 8787)
  --host <addr>     the address to bind (default 127.0.0.1)
  --config, --store, --portal and the two dead-letter limits   as for replay`,
  verify: `Usage: integrations verify <file | dir>... [--config <file>] [--json]

Checks each recorded webhook's signature and replay window (measured from
its receivedAt), validates its payload, and prints the request it becomes.
Delivers nothing and writes nothing. Exits 1 if any is refused.

Options:
  --config <file>   the configuration file
  --json            print the events as JSON`,
  dlq: `Usage: integrations dlq list [--all] [--json]
       integrations dlq show <id>
       integrations dlq replay <id>... | --all

The dead-letter queue: webhooks refused at the signature or the payload
check, and requests the portal would not take. "list" shows the open
entries (--all includes resolved ones). "replay" tries entries again with
the current secrets and portal, and resolves those that go through; it
exits 1 if any stays open.

Options:
  --config, --store, --portal and the two dead-letter limits   as for replay`,
  sign: `Usage: integrations sign <payload.json> --source <name> [--at <time>] [--id <id>] [--config <file>]

Signs a payload the way the source signs it, with the secrets configured
for that source, and prints the recorded webhook as JSON. Use it to make
test webhooks for your own receiver.

Options:
  --source <name>   crm, helpdesk, payments or forms (required)
  --at <time>       the signing time, RFC 3339 (default: now)
  --id <id>         the message id, for the payments scheme (default: msg-<seconds>)`,
  validate: `Usage: integrations validate <file.json> --schema <name>

Validates a JSON file against a published schema and prints every error
with its JSON Pointer. Exits 1 if it is not valid.

Options:
  --schema <name>   one of: ${Object.keys(SCHEMA_FILES).join(", ")}`,
  schemas: `Usage: integrations schemas

Lists the published schemas: the short name, the file and the $id.`,
};

const COMMON = { config: "string", store: "string", portal: "string", "dead-letter-max-body-bytes": "string", "dead-letter-max-entries": "string" };
const FLAGS = {
  replay: { ...COMMON, json: "boolean" },
  listen: { ...COMMON, port: "string", host: "string" },
  verify: { config: "string", json: "boolean" },
  dlq: { ...COMMON, all: "boolean", json: "boolean" },
  sign: { config: "string", source: "string", at: "string", id: "string" },
  validate: { schema: "string" },
  schemas: {},
};

export class UsageError extends Error {}

/** Parse `argv` for one command against its known flags. */
export function parseArgs(args, spec) {
  const positionals = [];
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (!arg.startsWith("--") || arg === "-") {
      if (arg.startsWith("-") && arg !== "-") throw new UsageError(`unknown option ${arg}`);
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const key = arg.slice(2, eq < 0 ? undefined : eq);
    const type = spec[key];
    if (!type) throw new UsageError(`unknown option --${key}`);
    if (type === "boolean") {
      if (eq >= 0) throw new UsageError(`--${key} takes no value`);
      options[key] = true;
    } else {
      const value = eq >= 0 ? arg.slice(eq + 1) : args[++i];
      if (value === undefined || (eq < 0 && value.startsWith("--"))) throw new UsageError(`--${key} needs a value`);
      options[key] = value;
    }
  }
  return { positionals, options };
}

/** Expand files and folders into recorded-webhook files, folders read in name order. */
async function webhookFiles(ctx, paths) {
  const files = [];
  for (const path of paths) {
    const full = resolve(ctx.cwd, path);
    const info = await stat(full).catch(() => null);
    if (!info) throw new UsageError(`${path} does not exist`);
    if (info.isDirectory()) {
      const names = (await readdir(full)).filter((name) => name.endsWith(".webhook.json")).sort();
      if (names.length === 0) throw new UsageError(`${path} holds no *.webhook.json files`);
      files.push(...names.map((name) => join(full, name)));
    } else {
      files.push(full);
    }
  }
  return files;
}

async function readWebhook(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    throw new Error(`cannot read ${file}: ${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not JSON: ${error.message}`);
  }
}

async function configFor(ctx, options) {
  const config = await loadConfig({ cwd: ctx.cwd, env: ctx.env, file: options.config });
  if (options.store) config.storeDir = resolve(ctx.cwd, options.store);
  if (options.portal) config.portal.url = options.portal;
  for (const [flag, key] of [["dead-letter-max-body-bytes", "deadLetterMaxBodyBytes"], ["dead-letter-max-entries", "deadLetterMaxEntries"]]) {
    if (options[flag] === undefined) continue;
    if (!/^[1-9][0-9]*$/.test(options[flag])) throw new UsageError(`--${flag} must be a positive whole number`);
    config[key] = Number(options[flag]);
  }
  return config;
}

function pipelineFor(ctx, config, { needPortal = true } = {}) {
  if (needPortal && !config.portal.url) throw new Error("no portal address: set PORTAL_URL, portal.url in the config, or --portal");
  if (needPortal && !config.portal.token) throw new Error("no intake token: set PORTAL_INTAKE_TOKEN");
  return createPipeline({
    storeDir: config.storeDir,
    sources: config.sources,
    portal: config.portal,
    deadLetterMaxBodyBytes: config.deadLetterMaxBodyBytes,
    deadLetterMaxEntries: config.deadLetterMaxEntries,
    retry: config.delivery,
    fetch: ctx.fetch,
    clock: ctx.clock,
    random: ctx.random,
  });
}

const show = (ctx, file) => relative(ctx.cwd, file) || basename(file);

function retryNote(outcome) {
  if (!outcome.attempts || outcome.attempts < 2) return "";
  const failed = outcome.history.slice(0, -1).map((h) => h.status ?? "no answer");
  return ` (retried after ${failed.join(", ")})`;
}

/** One line per outcome, shared by replay and listen: what, which kind, what happened. */
function describe(ctx, outcome) {
  const { paint } = ctx;
  const id = (outcome.externalId ?? outcome.source ?? "?").padEnd(19);
  const type = (outcome.type ?? "").padEnd(8);
  switch (outcome.result) {
    case "delivered":
      return `  ${paint.green("✓")} ${id} ${type} delivered as ${outcome.requestId ?? "a request"}${outcome.duplicateAtPortal ? ", the portal already had it" : ""}${retryNote(outcome)}`;
    case "duplicate":
      return `  ${paint.dim("-")} ${id} ${type} duplicate dropped${outcome.requestId ? `, already ${outcome.requestId}` : ""}`;
    case "ignored":
      return `  ${paint.dim("·")} ${id} ${"ignored".padEnd(8)} ${outcome.reason}`;
    default:
      return `  ${paint.red("✗")} ${id} ${"refused".padEnd(8)} ${outcome.reason} -> ${outcome.deadLetterId}`;
  }
}

async function replay(ctx, paths, options) {
  if (paths.length === 0) throw new UsageError("replay needs at least one file or folder: integrations replay <file | dir>...");
  const files = await webhookFiles(ctx, paths);
  const config = await configFor(ctx, options);
  const pipeline = pipelineFor(ctx, config);
  const outcomes = [];
  for (const file of files) {
    const webhook = await readWebhook(file);
    const windowFrom = typeof webhook?.receivedAt === "string" ? Date.parse(webhook.receivedAt) : NaN;
    const outcome = await pipeline.handle(webhook, { windowFrom: Number.isFinite(windowFrom) ? windowFrom : ctx.clock.now() });
    outcomes.push({ file: show(ctx, file), ...outcome });
    if (!options.json) ctx.out(describe(ctx, outcome));
  }
  const count = (result) => outcomes.filter((o) => o.result === result).length;
  const dead = count("dead-lettered");
  if (options.json) {
    ctx.out(JSON.stringify(outcomes.map(({ history, ...rest }) => rest), null, 2));
  } else {
    ctx.out("");
    ctx.out(`${plural(files.length, "webhook")}: ${count("delivered")} delivered, ${count("duplicate")} duplicate dropped, ${count("ignored")} ignored, ${dead} dead-lettered`);
  }
  return dead > 0 ? EXIT.FAILED : EXIT.OK;
}

async function verifyCommand(ctx, paths, options) {
  if (paths.length === 0) throw new UsageError("verify needs at least one file or folder");
  const files = await webhookFiles(ctx, paths);
  const config = await configFor(ctx, options);
  const results = [];
  for (const file of files) {
    const webhook = await readWebhook(file);
    const result = await receive(webhook, {
      secrets: config.sources[webhook?.source]?.secrets ?? [],
      toleranceSeconds: config.sources[webhook?.source]?.toleranceSeconds,
      now: Date.parse(webhook?.receivedAt),
    });
    results.push({ file: show(ctx, file), ...result });
    if (options.json) continue;
    const { paint } = ctx;
    if (result.status === "event") {
      const { event } = result;
      ctx.out(`${paint.green("✓")} ${show(ctx, file)}: ${event.id}, ${event.request.type}, key ${event.signature.keyIndex}, signed ${event.signature.signedAt}`);
    } else if (result.status === "ignored") {
      ctx.out(`${paint.dim("·")} ${show(ctx, file)}: ignored, ${result.reason}`);
    } else {
      ctx.out(`${paint.red("✗")} ${show(ctx, file)}: refused at ${result.stage}, ${result.reason}`);
      for (const error of result.errors ?? []) ctx.out(`    ${error.path || "/"} ${error.message}`);
    }
  }
  if (options.json) ctx.out(JSON.stringify(results, null, 2));
  return results.some((r) => r.status === "refused") ? EXIT.FAILED : EXIT.OK;
}

async function dlq(ctx, [action, ...ids], options) {
  if (!["list", "show", "replay"].includes(action)) throw new UsageError("dlq needs an action: list, show <id> or replay <id>... | --all");
  const config = await configFor(ctx, options);
  const pipeline = pipelineFor(ctx, config, { needPortal: action === "replay" });
  const { paint } = ctx;
  if (action === "list") {
    if (ids.length > 0) throw new UsageError("dlq list takes no arguments");
    const entries = await pipeline.deadLetters.list({ all: options.all });
    if (options.json) {
      ctx.out(JSON.stringify(entries, null, 2));
      return EXIT.OK;
    }
    for (const entry of entries) {
      const status = entry.status === "open" ? paint.red("open") : paint.dim("resolved");
      ctx.out(`${entry.id}  ${status}  ${entry.stage.padEnd(9)} ${entry.source.padEnd(9)} ${entry.reason}`);
    }
    const open = entries.filter((entry) => entry.status === "open").length;
    ctx.out(entries.length === 0 ? "The dead-letter queue is empty." : `${plural(open, "open entry", "open entries")} in the dead-letter queue`);
    return EXIT.OK;
  }
  if (action === "show") {
    if (ids.length !== 1) throw new UsageError("dlq show needs one id: integrations dlq show DLQ-0001");
    const entry = await pipeline.deadLetters.get(ids[0]);
    if (!entry) {
      ctx.err(`no dead-letter entry ${ids[0]}`);
      return EXIT.FAILED;
    }
    ctx.out(JSON.stringify(entry, null, 2));
    return EXIT.OK;
  }
  if (options.all && ids.length > 0) throw new UsageError("dlq replay takes ids or --all, not both");
  const targets = options.all ? (await pipeline.deadLetters.list()).map((entry) => entry.id) : ids;
  if (targets.length === 0) {
    if (!options.all) throw new UsageError("dlq replay needs ids or --all");
    ctx.out("The dead-letter queue has no open entries.");
    return EXIT.OK;
  }
  let open = 0;
  for (const id of targets) {
    const outcome = await pipeline.replay(id);
    if (outcome.result === "missing") {
      ctx.out(`${paint.red("✗")} ${id}: no such entry`);
      open++;
    } else if (outcome.result === "already-resolved") {
      ctx.out(`${paint.dim("-")} ${id}: already resolved`);
    } else {
      ctx.out(`${outcome.resolved ? paint.green("✓") : paint.red("✗")} ${id} ${outcome.summary}`);
      if (!outcome.resolved) open++;
    }
  }
  return open > 0 ? EXIT.FAILED : EXIT.OK;
}

async function sign(ctx, [file, ...rest], options) {
  if (!file || rest.length > 0) throw new UsageError("sign needs one payload file: integrations sign <payload.json> --source <name>");
  if (!options.source) throw new UsageError("sign needs --source <name>");
  if (!Object.hasOwn(SOURCES, options.source)) throw new UsageError(`unknown source "${options.source}" (known: ${Object.keys(SOURCES).join(", ")})`);
  const at = options.at === undefined ? new Date(ctx.clock.now()) : new Date(options.at);
  if (Number.isNaN(at.getTime())) throw new UsageError(`--at "${options.at}" is not a date-time`);
  const config = await configFor(ctx, options);
  const secrets = config.sources[options.source]?.secrets;
  if (!secrets) throw new Error(`no secrets for ${options.source}: set ${secretsVariable(options.source)} or sources.${options.source}.secrets`);
  let body;
  try {
    body = JSON.stringify(JSON.parse(await readFile(resolve(ctx.cwd, file), "utf8")));
  } catch (error) {
    throw new Error(`${file}: ${error.message}`);
  }
  const timestamp = Math.floor(at.getTime() / 1000);
  const headers = SOURCES[options.source].scheme.sign({ body, secret: secrets[0], secrets, timestamp, id: options.id ?? `msg-${timestamp}` });
  const webhook = { source: options.source, receivedAt: new Date(timestamp * 1000).toISOString().replace(".000Z", "Z"), headers: { "content-type": "application/json", ...headers }, body };
  ctx.out(JSON.stringify(webhook, null, 2));
  return EXIT.OK;
}

async function validateCommand(ctx, [file, ...rest], options) {
  if (!file || rest.length > 0) throw new UsageError("validate needs one file: integrations validate <file.json> --schema <name>");
  if (!options.schema) throw new UsageError(`validate needs --schema <name>, one of: ${Object.keys(SCHEMA_FILES).join(", ")}`);
  if (!Object.hasOwn(SCHEMA_FILES, options.schema)) throw new UsageError(`unknown schema "${options.schema}" (known: ${Object.keys(SCHEMA_FILES).join(", ")})`);
  let value;
  try {
    value = JSON.parse(await readFile(resolve(ctx.cwd, file), "utf8"));
  } catch (error) {
    throw new Error(`${file}: ${error.message}`);
  }
  const { validate } = await loadSchemas();
  const result = validate(options.schema, value);
  if (result.ok) {
    ctx.out(`${ctx.paint.green("✓")} ${file} is a valid ${options.schema}`);
    return EXIT.OK;
  }
  ctx.out(`${ctx.paint.red("✗")} ${file} is not a valid ${options.schema}: ${plural(result.errors.length, "error")}`);
  for (const error of result.errors) ctx.out(`  ${error.path || "/"} ${error.message}`);
  return EXIT.FAILED;
}

async function schemas(ctx, positionals) {
  if (positionals.length > 0) throw new UsageError("schemas takes no arguments");
  const { ids } = await loadSchemas();
  const width = Math.max(...Object.keys(SCHEMA_FILES).map((name) => name.length));
  for (const [name, file] of Object.entries(SCHEMA_FILES)) ctx.out(`${name.padEnd(width)}  schemas/${file}  ${ids[name]}`);
  return EXIT.OK;
}

async function listen(ctx, positionals, options) {
  if (positionals.length > 0) throw new UsageError("listen takes no arguments");
  const port = options.port === undefined ? 8787 : Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`--port "${options.port}" is not a port number`);
  const config = await configFor(ctx, options);
  const pipeline = pipelineFor(ctx, config);
  const server = createWebhookServer({ pipeline, clock: ctx.clock, onOutcome: (outcome) => ctx.out(describe(ctx, outcome)) });
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, options.host ?? "127.0.0.1", resolveListen);
  });
  const { address, port: bound } = server.address();
  ctx.out(`Listening on http://${address}:${bound}/webhooks/<source> (${Object.keys(SOURCES).join(", ")})`);
  ctx.out(`Delivering to ${config.portal.url}; store ${relative(ctx.cwd, config.storeDir) || "."}`);
  const stop = ctx.stop ?? new Promise((done) => process.once("SIGINT", done));
  await stop;
  await new Promise((done) => server.close(done));
  return EXIT.OK;
}

const COMMANDS = { replay, listen, verify: verifyCommand, dlq, sign, validate: validateCommand, schemas };

/**
 * Run the CLI.
 * @param io  { cwd, env, stdout, stderr, clock, fetch, random, stop } all optional
 * @returns   the exit code
 */
export async function run(args, io = {}) {
  const env = io.env ?? process.env;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const paint = painter(useColour({ isTTY: stdout.isTTY, env }));
  const ctx = {
    cwd: io.cwd ?? process.cwd(),
    env,
    paint,
    clock: io.clock ?? systemClock,
    fetch: io.fetch,
    random: io.random,
    stop: io.stop,
    out: (line) => stdout.write(`${line}\n`),
    err: (line) => stderr.write(`${line}\n`),
  };
  const [command, ...rest] = args;
  if (command === undefined) {
    ctx.out(HELP.main);
    return EXIT.USAGE;
  }
  if (command === "-h" || command === "--help") {
    ctx.out(HELP.main);
    return EXIT.OK;
  }
  if (command === "-v" || command === "--version") {
    ctx.out(VERSION);
    return EXIT.OK;
  }
  if (command === "help") {
    const topic = rest[0];
    if (topic === undefined) {
      ctx.out(HELP.main);
      return EXIT.OK;
    }
    if (!Object.hasOwn(HELP, topic) || topic === "main") {
      ctx.err(`unknown command "${topic}"; run: integrations help`);
      return EXIT.USAGE;
    }
    ctx.out(HELP[topic]);
    return EXIT.OK;
  }
  if (!Object.hasOwn(COMMANDS, command)) {
    ctx.err(`unknown command "${command}"; run: integrations help`);
    return EXIT.USAGE;
  }
  try {
    const { positionals, options } = parseArgs(rest, FLAGS[command]);
    if (options.help) {
      ctx.out(HELP[command]);
      return EXIT.OK;
    }
    return await COMMANDS[command](ctx, positionals, options);
  } catch (error) {
    if (error instanceof UsageError) {
      ctx.err(`${paint.red("error:")} ${error.message}`);
      ctx.err(`Run: integrations help ${command}`);
      return EXIT.USAGE;
    }
    ctx.err(`${paint.red("error:")} ${error.message}`);
    return EXIT.FAILED;
  }
}
