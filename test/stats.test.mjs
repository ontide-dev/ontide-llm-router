import { test } from "node:test";
import assert from "node:assert/strict";
import { startUpstream, startRouter, makeConfig, replyJson, post } from "./helpers.mjs";

const SECRET = "sk-test-SECRET-do-not-leak-9f3a";

test("/health reports uptime and provider counts", async (t) => {
  const upstream = await startUpstream((req, res) => replyJson(res, 200, {}));
  t.after(() => upstream.close());

  const router = await startRouter(
    makeConfig([
      { id: "a", protocol: "openai", baseUrl: upstream.url },
      { id: "b", protocol: "anthropic", baseUrl: upstream.url },
    ]),
  );
  t.after(() => router.shutdown());

  const health = await (await fetch(router.url + "/health")).json();
  assert.equal(health.ok, true);
  assert.equal(health.healthyProviders, 2);
  assert.equal(health.totalProviders, 2);
  assert.equal(typeof health.uptimeSec, "number");
});

test("/stats counts attempts, successes and average TTFB without leaking secrets", async (t) => {
  const upstream = await startUpstream((req, res) => replyJson(res, 200, { ok: true }));
  t.after(() => upstream.close());

  const router = await startRouter(
    makeConfig([{ id: "primary", protocol: "openai", baseUrl: upstream.url, apiKey: SECRET }]),
  );
  t.after(() => router.shutdown());

  await post(router.url, "/v1/chat/completions", { model: "m" });
  await post(router.url, "/v1/chat/completions", { model: "m" });

  const raw = await (await fetch(router.url + "/stats")).text();
  assert.equal(raw.includes("SECRET"), false);
  assert.equal(raw.includes(upstream.url), false);
  assert.equal(raw.includes("authorization"), false);

  const stats = JSON.parse(raw);
  assert.equal(stats.requests, 2);
  assert.equal(stats.providers.length, 1);
  const provider = stats.providers[0];
  assert.equal(provider.id, "primary");
  assert.equal(provider.requests, 2);
  assert.equal(provider.successes, 2);
  assert.equal(provider.available, true);
  assert.equal(provider.lastError, null);
  assert.equal(typeof provider.avgTtfbMs, "number");
  assert.ok(provider.avgTtfbMs >= 0);
});

test("failed attempts expose a sanitized reason, never the upstream body or key", async (t) => {
  const upstream = await startUpstream((req, res) =>
    replyJson(res, 429, { error: { message: `denied for key ${SECRET}` } }, { "retry-after": "5" }),
  );
  t.after(() => upstream.close());

  const router = await startRouter(
    makeConfig([{ id: "primary", protocol: "openai", baseUrl: upstream.url, apiKey: SECRET }]),
  );
  t.after(() => router.shutdown());

  await post(router.url, "/v1/chat/completions", { model: "m" });

  const raw = await (await fetch(router.url + "/stats")).text();
  assert.equal(raw.includes("SECRET"), false);
  const stats = JSON.parse(raw);
  assert.equal(stats.providers[0].lastError, "upstream HTTP 429");
  assert.ok(stats.providers[0].cooldownRemainingSec >= 4);
});
