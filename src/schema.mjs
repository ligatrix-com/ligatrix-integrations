// A small JSON Schema (2020-12) validator for the keywords the schemas in
// schemas/ use, and nothing else. A keyword it does not implement is refused
// when the schema is loaded, so a schema can never be silently half-checked.

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA_DIR = fileURLToPath(new URL("../schemas", import.meta.url));

const ANNOTATIONS = new Set(["$schema", "$id", "$comment", "title", "description", "examples", "default", "$defs"]);
const KEYWORDS = new Set([
  "$ref", "type", "enum", "const", "properties", "required", "additionalProperties", "items", "minItems", "maxItems",
  "minLength", "maxLength", "pattern", "format", "minimum", "maximum", "allOf", "if", "then", "else",
]);
const TYPES = new Set(["object", "array", "string", "integer", "number", "boolean", "null"]);
const FORMATS = new Set(["date-time"]);

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?([Zz]|([+-])(\d{2}):(\d{2}))$/;

/** True when `text` is an RFC 3339 date-time with a real calendar date and time. */
export function isDateTime(text) {
  const m = RFC3339.exec(text);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day > days || hour > 23 || minute > 59 || second > 60) return false;
  if (m[8].length > 1 && (Number(m[10]) > 23 || Number(m[11]) > 59)) return false;
  return true;
}

const typeOf = (value) => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
};

function matchesType(value, type) {
  switch (type) {
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "array": return Array.isArray(value);
    case "object": return typeOf(value) === "object";
    default: return typeOf(value) === type;
  }
}

const escapePointer = (key) => String(key).replace(/~/g, "~0").replace(/\//g, "~1");
const describe = (value) => (typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value) ?? String(value));

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeOf(a) !== typeOf(b) || typeof a !== "object" || a === null) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
}

/** A set of schemas that can refer to one another by `$id`. */
export class SchemaRegistry {
  #byId = new Map();
  #patterns = new Map();

  /** Add a schema; checks every keyword in it first. Returns its `$id`. */
  add(schema) {
    if (typeOf(schema) !== "object" || typeof schema.$id !== "string") throw new Error("a schema needs a string $id");
    if (this.#byId.has(schema.$id)) throw new Error(`schema ${schema.$id} is already loaded`);
    this.#lint(schema, schema.$id, "#");
    this.#byId.set(schema.$id, schema);
    return schema.$id;
  }

  /** The schema loaded under `id`, if any. */
  get(id) {
    return this.#byId.get(id);
  }

  /** Every loaded `$id`. */
  ids() {
    return [...this.#byId.keys()];
  }

  /** Check every `$ref` points at something loaded. Call once all schemas are added. */
  resolveAll() {
    for (const [id, schema] of this.#byId) this.#walkRefs(schema, id);
  }

  /**
   * Validate `value` against the schema loaded under `id`.
   * Returns `{ ok, errors }`, each error `{ path, message }` with `path` a JSON Pointer.
   */
  validate(id, value) {
    const schema = this.#byId.get(id);
    if (!schema) throw new Error(`no schema loaded as ${id}`);
    const errors = [];
    this.#check(schema, value, "", id, errors);
    return { ok: errors.length === 0, errors };
  }

  #lint(schema, base, where) {
    if (typeof schema === "boolean") return;
    if (typeOf(schema) !== "object") throw new Error(`${base}${where}: a schema must be an object or a boolean`);
    for (const key of Object.keys(schema)) {
      if (!KEYWORDS.has(key) && !ANNOTATIONS.has(key)) throw new Error(`${base}${where}: keyword "${key}" is not supported`);
    }
    if (schema.$id !== undefined && where !== "#") throw new Error(`${base}${where}: nested $id is not supported`);
    const types = schema.type === undefined ? [] : [].concat(schema.type);
    for (const type of types) if (!TYPES.has(type)) throw new Error(`${base}${where}: unknown type "${type}"`);
    if (schema.format !== undefined && !FORMATS.has(schema.format)) throw new Error(`${base}${where}: format "${schema.format}" is not supported`);
    if (schema.pattern !== undefined) this.#pattern(schema.pattern);
    if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) throw new Error(`${base}${where}: enum must be a non-empty list`);
    if (schema.required !== undefined && !(Array.isArray(schema.required) && schema.required.every((k) => typeof k === "string"))) {
      throw new Error(`${base}${where}: required must be a list of names`);
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) this.#lint(sub, base, `${where}/properties/${escapePointer(key)}`);
    for (const [key, sub] of Object.entries(schema.$defs ?? {})) this.#lint(sub, base, `${where}/$defs/${escapePointer(key)}`);
    for (const key of ["additionalProperties", "items", "if", "then", "else"]) {
      if (schema[key] !== undefined) this.#lint(schema[key], base, `${where}/${key}`);
    }
    (schema.allOf ?? []).forEach((sub, i) => this.#lint(sub, base, `${where}/allOf/${i}`));
  }

  #walkRefs(schema, base) {
    if (typeOf(schema) !== "object") return;
    if (schema.$ref !== undefined) this.#resolve(schema.$ref, base);
    for (const value of Object.values(schema)) {
      if (Array.isArray(value)) value.forEach((item) => this.#walkRefs(item, base));
      else if (typeOf(value) === "object") this.#walkRefs(value, base);
    }
  }

  #pattern(source) {
    let re = this.#patterns.get(source);
    if (!re) {
      re = new RegExp(source, "u");
      this.#patterns.set(source, re);
    }
    return re;
  }

  #resolve(ref, base) {
    const [doc, fragment = ""] = ref.split("#");
    const id = doc === "" ? base : doc;
    let target = this.#byId.get(id);
    if (!target) throw new Error(`$ref ${ref} points at a schema that is not loaded`);
    if (fragment) {
      for (const part of fragment.split("/").slice(1)) {
        const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
        target = target?.[key];
      }
      if (target === undefined) throw new Error(`$ref ${ref} points at nothing`);
    }
    return { schema: target, base: id };
  }

  #check(schema, value, path, base, errors) {
    if (schema === true) return;
    if (schema === false) {
      errors.push({ path, message: "is not allowed" });
      return;
    }
    if (schema.$ref !== undefined) {
      const target = this.#resolve(schema.$ref, base);
      this.#check(target.schema, value, path, target.base, errors);
    }
    if (schema.type !== undefined) {
      const types = [].concat(schema.type);
      if (!types.some((type) => matchesType(value, type))) {
        errors.push({ path, message: `must be ${types.join(" or ")}, not ${typeOf(value)}` });
        return;
      }
    }
    if (schema.const !== undefined && !deepEqual(value, schema.const)) errors.push({ path, message: `must be ${describe(schema.const)}` });
    if (schema.enum !== undefined && !schema.enum.some((option) => deepEqual(value, option))) {
      errors.push({ path, message: `must be one of ${schema.enum.map(describe).join(", ")}` });
    }
    if (typeof value === "string") this.#checkString(schema, value, path, errors);
    if (typeof value === "number") {
      if (schema.minimum !== undefined && value < schema.minimum) errors.push({ path, message: `must be at least ${schema.minimum}` });
      if (schema.maximum !== undefined && value > schema.maximum) errors.push({ path, message: `must be at most ${schema.maximum}` });
    }
    if (Array.isArray(value)) {
      if (schema.minItems !== undefined && value.length < schema.minItems) errors.push({ path, message: `must have at least ${schema.minItems} items` });
      if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push({ path, message: `must have at most ${schema.maxItems} items` });
      if (schema.items !== undefined) value.forEach((item, i) => this.#check(schema.items, item, `${path}/${i}`, base, errors));
    }
    if (typeOf(value) === "object") this.#checkObject(schema, value, path, base, errors);
    for (const sub of schema.allOf ?? []) this.#check(sub, value, path, base, errors);
    if (schema.if !== undefined) {
      const probe = [];
      this.#check(schema.if, value, path, base, probe);
      const branch = probe.length === 0 ? schema.then : schema.else;
      if (branch !== undefined) this.#check(branch, value, path, base, errors);
    }
  }

  #checkString(schema, value, path, errors) {
    const length = [...value].length; // code points, as the specification counts
    if (schema.minLength !== undefined && length < schema.minLength) errors.push({ path, message: `must be at least ${schema.minLength} characters` });
    if (schema.maxLength !== undefined && length > schema.maxLength) errors.push({ path, message: `must be at most ${schema.maxLength} characters` });
    if (schema.pattern !== undefined && !this.#pattern(schema.pattern).test(value)) errors.push({ path, message: `must match ${schema.pattern}` });
    if (schema.format === "date-time" && !isDateTime(value)) errors.push({ path, message: "must be an RFC 3339 date-time" });
  }

  #checkObject(schema, value, path, base, errors) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push({ path: `${path}/${escapePointer(key)}`, message: "is required" });
    }
    const properties = schema.properties ?? {};
    for (const [key, item] of Object.entries(value)) {
      const where = `${path}/${escapePointer(key)}`;
      if (Object.hasOwn(properties, key)) this.#check(properties[key], item, where, base, errors);
      else if (schema.additionalProperties === false) errors.push({ path: where, message: "is not an allowed property" });
      else if (typeOf(schema.additionalProperties) === "object") this.#check(schema.additionalProperties, item, where, base, errors);
    }
  }
}

/** Short names for the published schemas, by file. */
export const SCHEMA_FILES = Object.freeze({
  "intake-request": "intake-request.schema.json",
  event: "event.schema.json",
  webhook: "webhook.schema.json",
  "dead-letter": "dead-letter.schema.json",
  "source-crm": "sources/crm.schema.json",
  "source-helpdesk": "sources/helpdesk.schema.json",
  "source-payments": "sources/payments.schema.json",
  "source-forms": "sources/forms.schema.json",
});

let shared;

async function listJson(dir, prefix = "") {
  const files = [];
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await listJson(dir, name)));
    else if (entry.name.endsWith(".json")) files.push(name);
  }
  return files;
}

/**
 * Load every schema in schemas/ into one registry (once per process).
 * Returns `{ registry, ids }`, where `ids` maps the short names above to `$id`s.
 */
export async function loadSchemas(dir = SCHEMA_DIR) {
  if (dir === SCHEMA_DIR && shared) return shared;
  const registry = new SchemaRegistry();
  const ids = {};
  for (const [name, file] of Object.entries(SCHEMA_FILES)) {
    ids[name] = registry.add(JSON.parse(await readFile(join(dir, file), "utf8")));
  }
  const loaded = new Set(Object.values(SCHEMA_FILES));
  const extra = (await listJson(dir)).filter((file) => !loaded.has(file));
  if (extra.length > 0) throw new Error(`schemas/ holds files no name points at: ${extra.join(", ")}`);
  registry.resolveAll();
  const result = { registry, ids, validate: (name, value) => registry.validate(ids[name] ?? name, value) };
  if (dir === SCHEMA_DIR) shared = result;
  return result;
}
