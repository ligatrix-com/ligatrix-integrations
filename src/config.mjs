// Configuration: an optional JSON file, then the environment on top of it.
//
//   integrations.config.json   { "store", "portal": { "url" }, "delivery": {...}, "sources": { "<name>": { "secrets", "toleranceSeconds" } } }
//   PORTAL_URL                 the portal's base address (overrides the file)
//   PORTAL_INTAKE_TOKEN        the bearer token; read from the environment only, never from a file
//   INTEGRATIONS_STORE         the store folder (overrides the file)
//   INTEGRATIONS_SECRETS_CRM   "current,previous" secrets for one source (overrides the file)

import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { RETRY_DEFAULTS } from "./deliver.mjs";
import { DEFAULT_TOLERANCE_SECONDS } from "./signatures.mjs";
import { SOURCES } from "./sources/index.mjs";

export const CONFIG_FILE = "integrations.config.json";
export const DEFAULT_STORE = "var/integrations";

const TOP = new Set(["store", "portal", "delivery", "sources"]);
const DELIVERY = new Set(Object.keys(RETRY_DEFAULTS));

const envName = (source) => `INTEGRATIONS_SECRETS_${source.toUpperCase().replace(/-/g, "_")}`;

function fail(where, message) {
  throw new Error(`${where}: ${message}`);
}

function positiveInt(where, value, max) {
  if (!Number.isInteger(value) || value < 1 || value > max) fail(where, `must be a whole number from 1 to ${max}`);
  return value;
}

function secretsFrom(where, value) {
  const list = typeof value === "string" ? value.split(",").map((s) => s.trim()).filter(Boolean) : value;
  if (!Array.isArray(list) || list.length === 0 || !list.every((s) => typeof s === "string" && s.length >= 8)) {
    fail(where, "must be one or more secrets of at least 8 characters, the current one first");
  }
  return list;
}

/** Check a parsed config object and return it with defaults filled in. */
export function parseConfig(raw, where = "config") {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) fail(where, "must be a JSON object");
  for (const key of Object.keys(raw)) if (!TOP.has(key)) fail(where, `unknown setting "${key}"`);
  const delivery = { ...RETRY_DEFAULTS };
  for (const [key, value] of Object.entries(raw.delivery ?? {})) {
    if (!DELIVERY.has(key)) fail(`${where} delivery`, `unknown setting "${key}"`);
    delivery[key] = positiveInt(`${where} delivery.${key}`, value, key === "maxAttempts" ? 20 : 600_000);
  }
  const sources = {};
  for (const [name, value] of Object.entries(raw.sources ?? {})) {
    if (!Object.hasOwn(SOURCES, name)) fail(`${where} sources`, `unknown source "${name}" (known: ${Object.keys(SOURCES).join(", ")})`);
    for (const key of Object.keys(value ?? {})) if (key !== "secrets" && key !== "toleranceSeconds") fail(`${where} sources.${name}`, `unknown setting "${key}"`);
    sources[name] = {
      secrets: secretsFrom(`${where} sources.${name}.secrets`, value?.secrets),
      toleranceSeconds: value?.toleranceSeconds === undefined ? DEFAULT_TOLERANCE_SECONDS : positiveInt(`${where} sources.${name}.toleranceSeconds`, value.toleranceSeconds, 86_400),
    };
  }
  const portal = raw.portal ?? {};
  for (const key of Object.keys(portal)) {
    if (key === "token") fail(`${where} portal`, "the token is read from PORTAL_INTAKE_TOKEN only, never from a file");
    if (key !== "url") fail(`${where} portal`, `unknown setting "${key}"`);
  }
  if (raw.store !== undefined && (typeof raw.store !== "string" || !raw.store)) fail(`${where} store`, "must be a folder path");
  return { store: raw.store, portal: { url: portal.url }, delivery, sources };
}

async function exists(path) {
  return stat(path).then(() => true, () => false);
}

/**
 * Load the configuration for a run.
 * @param options.file  an explicit config file; otherwise integrations.config.json in `cwd`, if present
 */
export async function loadConfig({ cwd = process.cwd(), env = process.env, file } = {}) {
  let path = file ? resolve(cwd, file) : resolve(cwd, CONFIG_FILE);
  let raw = {};
  if (file || (await exists(path))) {
    let text;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      fail(file ?? CONFIG_FILE, error.code === "ENOENT" ? "file not found" : error.message);
    }
    try {
      raw = JSON.parse(text);
    } catch (error) {
      fail(file ?? CONFIG_FILE, `not valid JSON (${error.message})`);
    }
  } else {
    path = undefined;
  }
  const config = parseConfig(raw, file ?? CONFIG_FILE);
  for (const name of Object.keys(SOURCES)) {
    const value = env[envName(name)];
    if (value) {
      config.sources[name] = {
        toleranceSeconds: config.sources[name]?.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS,
        secrets: secretsFrom(envName(name), value),
      };
    }
  }
  return {
    file: path,
    storeDir: env.INTEGRATIONS_STORE ? resolve(cwd, env.INTEGRATIONS_STORE) : resolve(cwd, config.store ?? DEFAULT_STORE),
    portal: { url: env.PORTAL_URL || config.portal.url, token: env.PORTAL_INTAKE_TOKEN || undefined },
    delivery: config.delivery,
    sources: config.sources,
  };
}

export { envName as secretsVariable };
