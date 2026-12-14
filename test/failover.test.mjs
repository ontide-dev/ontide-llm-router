import { test } from "node:test";
import assert from "node:assert/strict";
import { startUpstream, startRouter, makeConfig, replyJson, post } from "./helpers.mjs";

test("429 with Retry-After fails over to the next provider", async (t) => {
  const primary = await startUpstream((req, res) => replyJson(res, 429, { error: "slow down" }, { "retry-after": "2" }));
  const secondary = await startUpstream((req, res) => replyJson(res, 200, { served_by: "b" }));
  t.after(() => Promise.all([primary.close(), secondary.close()]));

  const router = await startRouter(
    makeConfig([
      { id: "a", protocol: "openai", baseUrl: primary.url },
      { id: "b", protocol: "openai", baseUrl: secondary.url },
    ]),
  );
  t.after(() => router.shutdown());

  const res = await post(router.url, "/v1/chat/completions", { model: "m", messages: [] });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).served_by, "b");
  assert.equal(primary.count, 1);
  assert.equal(secondary.count, 1);

  const stats = await (await fetch(router.url + "/stats")).json();
  const a = stats.providers.find((p) => p.id === "a");
  assert.equal(a.available, false);
  assert.ok(a.cooldownRemainingSec >= 1 && a.cooldownRemainingSec <= 2);
  assert.equal(a.lastError, "upstream HTTP 429");
  assert.equal(stats.failovers, 1);
});

test("503 fails over", async (t) => {
  const primary = await startUpstream((req, res) => replyJson(res, 503, { error: "unavailable" }));
  const secondary = await startUpstream((req, res) => replyJson(res, 200, { ok: true }));
  t.after(() => Promise.all([primary.close(), secondary.close()]));

  const router = await startRouter(
    makeConfig([
      { id: "a", protocol: "openai", baseUrl: primary.url },
      { id: "b", protocol: "openai", baseUrl: secondary.url },
    ]),
  );
  t.after(() => router.shutdown());

  const res = await post(router.url, "/v1/chat/completions", { model: "m" });
  assert.equal(res.status, 200);
  assert.equal(secondary.count, 1);
});

test("TTFB timeout fails over without waiting for the upstream", async (t) => {
  const slow = await startUpstream(() => {
    /* never answers */
  });
  const fast = await startUpstream((req, res) => replyJson(res, 200, { ok: true }));
  t.after(() => Promise.all([slow.close(), fast.close()]));

  const router = await startRouter(
    makeConfig(
      [
        { id: "slow", protocol: "openai", baseUrl: slow.url },
        { id: "fast", protocol: "openai", baseUrl: fast.url },
      ],
      { timeoutMs: { connect: 500, ttfb: 80 } },
    ),
  );
  t.after(() => router.shutdown());

  const started = performance.now();
  const res = await post(router.url, "/v1/chat/completions", { model: "m" });
  const elapsed = performance.now() - started;

  assert.equal(res.status, 200);
  assert.ok(elapsed < 1500, `expected fast failover, took ${Math.round(elapsed)}ms`);
  assert.equal(fast.count, 1);

  const stats = await (await fetch(router.url + "/stats")).json();
  assert.equal(stats.providers[0].lastError, "no response within 80ms");
});

test("network errors (closed port) fail over", async (t) => {
  const alive = await startUpstream((req, res) => replyJson(res, 200, { ok: true }));
  t.after(() => alive.close());

  const router = await startRouter(
    makeConfig([
      { id: "dead", protocol: "openai", baseUrl: "http://127.0.0.1:1" },
      { id: "alive", protocol: "openai", baseUrl: alive.url },
    ]),
  );
  t.after(() => router.shutdown());

  const res = await post(router.url, "/v1/chat/completions", { model: "m" });
  assert.equal(res.status, 200);
  assert.equal(alive.count, 1);
});

test("all providers failing returns a single sanitized 502", async (t) => {
  const a = await startUpstream((req, res) => replyJson(res, 503, {}));
  const b = await startUpstream((req, res) => replyJson(res, 500, {}));
  t.after(() => Promise.all([a.close(), b.close()]));

  const router = await startRouter(
    makeConfig([
      { id: "a", protocol: "openai", baseUrl: a.url },
      { id: "b", protocol: "openai", baseUrl: b.url },
    ]),
  );
  t.after(() => router.shutdown());

  const res = await post(router.url, "/v1/chat/completions", { model: "m" });
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.match(body.error.message, /all providers failed after 2 attempt/);
  assert.equal(a.count, 1);
  assert.equal(b.count, 1);
});

test("a model no provider can serve is rejected with 503", async (t) => {
  const a = await startUpstream((req, res) => replyJson(res, 200, {}));
  t.after(() => a.close());

  const router = await startRouter(
    makeConfig([{ id: "a", protocol: "openai", baseUrl: a.url, models: { "smart-fast": "x" } }]),
  );
  t.after(() => router.shutdown());

  const res = await post(router.url, "/v1/chat/completions", { model: "smart-fast" }, {});
  assert.equal(res.status, 200); // provider a maps smart-fast -> x, so it is eligible
  assert.equal(a.calls[0].json.model, "x");

  const missing = await post(router.url, "/v1/messages", { model: "smart-fast" });
  assert.equal(missing.status, 503); // no anthropic provider configured
});
