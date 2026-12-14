import { test } from "node:test";
import assert from "node:assert/strict";
import { startUpstream, startRouter, makeConfig, replyJson, post, sleep } from "./helpers.mjs";

test("a cooled-down provider is skipped by the next request", async (t) => {
  const primary = await startUpstream((req, res) => replyJson(res, 429, {}));
  const secondary = await startUpstream((req, res) => replyJson(res, 200, { ok: true }));
  t.after(() => Promise.all([primary.close(), secondary.close()]));

  const router = await startRouter(
    makeConfig([
      { id: "a", protocol: "openai", baseUrl: primary.url },
      { id: "b", protocol: "openai", baseUrl: secondary.url },
    ]),
  );
  t.after(() => router.shutdown());

  await post(router.url, "/v1/chat/completions", { model: "m" });
  assert.equal(primary.count, 1);

  await post(router.url, "/v1/chat/completions", { model: "m" });
  assert.equal(primary.count, 1, "primary stayed in cooldown");
  assert.equal(secondary.count, 2);
});

test("the provider is retried once the cooldown expires", async (t) => {
  let healthy = false;
  const primary = await startUpstream((req, res) =>
    healthy ? replyJson(res, 200, { ok: true }) : replyJson(res, 503, {}),
  );
  const secondary = await startUpstream((req, res) => replyJson(res, 200, { ok: true }));
  t.after(() => Promise.all([primary.close(), secondary.close()]));

  const router = await startRouter(
    makeConfig(
      [
        { id: "a", protocol: "openai", baseUrl: primary.url },
        { id: "b", protocol: "openai", baseUrl: secondary.url },
      ],
      { cooldownSec: 0.15 },
    ),
  );
  t.after(() => router.shutdown());

  await post(router.url, "/v1/chat/completions", { model: "m" });
  assert.equal(primary.count, 1);

  healthy = true;
  await sleep(260);
  const res = await post(router.url, "/v1/chat/completions", { model: "m" });
  assert.equal(res.status, 200);
  assert.equal(primary.count, 2, "primary was tried again after cooldown");

  const stats = await (await fetch(router.url + "/stats")).json();
  assert.equal(stats.providers[0].available, true);
  assert.equal(stats.providers[0].lastError, null);
});

test("when every provider is cooling down, the soonest-expiring one is still tried", async (t) => {
  const a = await startUpstream((req, res) => replyJson(res, 503, {}));
  const b = await startUpstream((req, res) => replyJson(res, 503, {}));
  t.after(() => Promise.all([a.close(), b.close()]));

  const router = await startRouter(
    makeConfig(
      [
        { id: "a", protocol: "openai", baseUrl: a.url },
        { id: "b", protocol: "openai", baseUrl: b.url },
      ],
      { cooldownSec: 30 },
    ),
  );
  t.after(() => router.shutdown());

  const first = await post(router.url, "/v1/chat/completions", { model: "m" });
  assert.equal(first.status, 502);
  assert.equal(a.count + b.count, 2);

  const second = await post(router.url, "/v1/chat/completions", { model: "m" });
  assert.equal(second.status, 502);
  assert.equal(a.count + b.count, 4, "no deadlock: the cooled providers were still attempted");

  const health = await (await fetch(router.url + "/health")).json();
  assert.equal(health.ok, false);
  assert.equal(health.healthyProviders, 0);
  assert.equal(health.totalProviders, 2);
});
