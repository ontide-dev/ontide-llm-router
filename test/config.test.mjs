import { test } from "node:test";
import assert from "node:assert/strict";
import { expandEnv, normalizeConfig, ConfigError } from "../src/config.mjs";
import { Breaker } from "../src/breaker.mjs";
import { parseRetryAfter } from "../src/upstream.mjs";

test("expandEnv resolves ${VAR} and ${VAR:-fallback}", () => {
  assert.equal(expandEnv("Bearer ${TOKEN}", { TOKEN: "abc" }), "Bearer abc");
  assert.equal(expandEnv("${MISSING:-http://127.0.0.1:11434}", {}), "http://127.0.0.1:11434");
  assert.equal(expandEnv("${EMPTY:-fallback}", { EMPTY: "" }), "fallback");
});

test("expandEnv throws on a missing variable", () => {
  assert.throws(() => expandEnv("${NOPE}", {}), ConfigError);
  assert.throws(() => expandEnv("${NOPE}", {}), /environment variable NOPE is not set/);
});

test("normalizeConfig applies defaults and records unset env vars", () => {
  const config = normalizeConfig(
    {
      providers: [
        { id: "p1", protocol: "openai", baseUrl: "https://example.test", apiKey: "${TEST_KEY_MISSING}" },
      ],
    },
    {},
  );

  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 4099);
  assert.equal(config.cooldownSec, 60);
  assert.deepEqual(config.timeoutMs, { connect: 5000, ttfb: 30000 });
  assert.equal(config.providers[0].apiKey, "");
  assert.deepEqual(config.missingEnv, ["TEST_KEY_MISSING"]);
});

test("normalizeConfig rejects malformed configs", () => {
  assert.throws(() => normalizeConfig({ providers: [] }, {}), /providers must be a non-empty array/);
  assert.throws(
    () => normalizeConfig({ providers: [{ id: "p", protocol: "grpc", baseUrl: "https://x.test" }] }, {}),
    /protocol must be/,
  );
  assert.throws(
    () => normalizeConfig({ providers: [{ id: "p", protocol: "openai", baseUrl: "not-a-url" }] }, {}),
    /absolute http/,
  );
  assert.throws(
    () =>
      normalizeConfig(
        {
          providers: [
            { id: "p", protocol: "openai", baseUrl: "https://x.test" },
            { id: "p", protocol: "openai", baseUrl: "https://y.test" },
          ],
        },
        {},
      ),
    /duplicate provider id/,
  );
  assert.throws(() => normalizeConfig({ providers: [{ id: "p", protocol: "openai", baseUrl: "http://x.test" }], port: 70000 }, {}), /port/);
});

test("aliases are collected across providers", () => {
  const config = normalizeConfig(
    {
      providers: [
        { id: "a", protocol: "openai", baseUrl: "https://a.test", models: { "smart-fast": "a-1" } },
        { id: "b", protocol: "openai", baseUrl: "https://b.test", models: { "smart-deep": "b-1" } },
      ],
    },
    {},
  );
  assert.deepEqual([...config.aliases].sort(), ["smart-deep", "smart-fast"]);
});

test("parseRetryAfter understands seconds, HTTP dates and garbage", () => {
  assert.equal(parseRetryAfter("7"), 7);
  assert.equal(parseRetryAfter(undefined), null);
  assert.equal(parseRetryAfter("soon"), null);

  const threeSeconds = new Date(Date.now() + 3000).toUTCString();
  const parsed = parseRetryAfter(threeSeconds);
  assert.ok(parsed > 1 && parsed <= 4);
});

test("Breaker honours Retry-After, caps it, and resets on success", () => {
  let now = 1_000_000;
  const breaker = new Breaker({ cooldownSec: 60, maxCooldownSec: 120, now: () => now });

  breaker.failure("a", { message: "429", retryAfterSec: 5 });
  assert.equal(breaker.remainingSec("a"), 5);
  assert.equal(breaker.isAvailable("a"), false);

  now += 5_100;
  assert.equal(breaker.isAvailable("a"), true);

  breaker.failure("a", { message: "429", retryAfterSec: 9999 });
  assert.equal(breaker.remainingSec("a"), 120, "Retry-After is capped by maxCooldownSec");

  breaker.success("a");
  assert.equal(breaker.isAvailable("a"), true);
  assert.equal(breaker.lastError("a"), null);
  assert.equal(breaker.failures("a"), 0);
});

test("Breaker.soonest picks the provider that recovers first", () => {
  let now = 0;
  const breaker = new Breaker({ cooldownSec: 60, now: () => now });
  breaker.failure("slow", { retryAfterSec: 50 });
  breaker.failure("fast", { retryAfterSec: 10 });
  assert.equal(breaker.soonest(["slow", "fast"]), "fast");

  now = 11_000;
  assert.equal(breaker.soonest(["slow", "fast"]), "fast");
  assert.equal(breaker.isAvailable("fast"), true);
});
