import { readFile } from "node:fs/promises";

export class ConfigError extends Error {}

const DEFAULTS = {
  host: "127.0.0.1",
  port: 4099,
  cooldownSec: 60,
  maxCooldownSec: 600,
  anthropicVersion: "2023-06-01",
  maxBodyBytes: 10 * 1024 * 1024,
  timeoutMs: { connect: 5000, ttfb: 30000 },
};

const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const PROTOCOLS = new Set(["openai", "anthropic"]);

function fail(message) {
  throw new ConfigError(message);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Expands `${NAME}` / `${NAME:-fallback}`; throws when a variable is missing. */
export function expandEnv(input, env = process.env) {
  return input.replace(ENV_PATTERN, (_match, name, fallback) => {
    const value = env[name];
    if (value !== undefined && value !== "") return value;
    if (fallback !== undefined) return fallback;
    fail(`environment variable ${name} is not set`);
  });
}

/** Expands like expandEnv but records missing names instead of throwing. */
function expandOptional(input, env, missing) {
  return input.replace(ENV_PATTERN, (_match, name, fallback) => {
    const value = env[name];
    if (value !== undefined && value !== "") return value;
    if (fallback !== undefined) return fallback;
    missing.add(name);
    return "";
  });
}

function positiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) fail(`${label} must be a positive integer`);
  return value;
}

function nonNegativeNumber(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    fail(`${label} must be a non-negative number`);
  }
  return value;
}

function normalizeProvider(raw, index, env, missing, seenIds) {
  const where = `providers[${index}]`;
  if (!isPlainObject(raw)) fail(`${where} must be an object`);

  const id = raw.id;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    fail(`${where}.id must match ${ID_PATTERN}`);
  }
  if (seenIds.has(id)) fail(`duplicate provider id "${id}"`);
  seenIds.add(id);

  if (!PROTOCOLS.has(raw.protocol)) {
    fail(`${where}.protocol must be "openai" or "anthropic"`);
  }

  if (typeof raw.baseUrl !== "string" || raw.baseUrl.trim() === "") {
    fail(`${where}.baseUrl is required`);
  }
  const baseUrl = expandOptional(raw.baseUrl.trim(), env, missing).replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    fail(`${where}.baseUrl must be an absolute http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail(`${where}.baseUrl must be an absolute http(s) URL`);
  }

  const apiKey = typeof raw.apiKey === "string" ? expandOptional(raw.apiKey, env, missing).trim() : "";

  let models = {};
  if (raw.models !== undefined) {
    if (!isPlainObject(raw.models)) fail(`${where}.models must be an object`);
    for (const [alias, target] of Object.entries(raw.models)) {
      if (typeof target !== "string" || target.trim() === "") {
        fail(`${where}.models["${alias}"] must be a non-empty string`);
      }
      models[alias] = target;
    }
    models = Object.freeze(models);
  }

  let headers = {};
  if (raw.headers !== undefined) {
    if (!isPlainObject(raw.headers)) fail(`${where}.headers must be an object`);
    for (const [name, value] of Object.entries(raw.headers)) {
      if (typeof value !== "string") fail(`${where}.headers["${name}"] must be a string`);
      headers[name.toLowerCase()] = expandOptional(value, env, missing);
    }
    headers = Object.freeze(headers);
  }

  return Object.freeze({
    id,
    protocol: raw.protocol,
    baseUrl,
    apiKey,
    models,
    headers,
  });
}

/**
 * Validates and normalizes a parsed config object. Pure: no I/O.
 * Missing env vars referenced by apiKey/baseUrl are collected in `missingEnv`
 * (the provider simply starts without credentials) instead of aborting.
 */
export function normalizeConfig(raw, env = process.env) {
  if (!isPlainObject(raw)) fail("config must be a JSON object");

  const port = raw.port === undefined ? DEFAULTS.port : positiveInt(raw.port, "port");
  if (port > 65535) fail("port must be <= 65535");

  const timeoutMs = { ...DEFAULTS.timeoutMs, ...(isPlainObject(raw.timeoutMs) ? raw.timeoutMs : {}) };
  positiveInt(timeoutMs.connect, "timeoutMs.connect");
  positiveInt(timeoutMs.ttfb, "timeoutMs.ttfb");

  if (!Array.isArray(raw.providers) || raw.providers.length === 0) {
    fail("providers must be a non-empty array");
  }

  const missing = new Set();
  const seenIds = new Set();
  const providers = raw.providers.map((p, i) => normalizeProvider(p, i, env, missing, seenIds));

  const aliases = new Set();
  for (const provider of providers) {
    for (const alias of Object.keys(provider.models)) aliases.add(alias);
  }

  return Object.freeze({
    host: typeof raw.host === "string" && raw.host.trim() !== "" ? raw.host.trim() : DEFAULTS.host,
    port,
    cooldownSec: raw.cooldownSec === undefined ? DEFAULTS.cooldownSec : nonNegativeNumber(raw.cooldownSec, "cooldownSec"),
    maxCooldownSec:
      raw.maxCooldownSec === undefined ? DEFAULTS.maxCooldownSec : nonNegativeNumber(raw.maxCooldownSec, "maxCooldownSec"),
    anthropicVersion:
      typeof raw.anthropicVersion === "string" && raw.anthropicVersion !== ""
        ? raw.anthropicVersion
        : DEFAULTS.anthropicVersion,
    maxBodyBytes: raw.maxBodyBytes === undefined ? DEFAULTS.maxBodyBytes : positiveInt(raw.maxBodyBytes, "maxBodyBytes"),
    timeoutMs,
    providers: Object.freeze(providers),
    aliases,
    missingEnv: Object.freeze([...missing]),
  });
}

export async function loadConfig(path, { env = process.env } = {}) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new ConfigError(`cannot read config file: ${error.code || error.message}`);
  }

  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`config file is not valid JSON: ${error.message}`);
  }

  return normalizeConfig(raw, env);
}
