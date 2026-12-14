import { test } from "node:test";
import assert from "node:assert/strict";
import { startUpstream, startRouter, makeConfig, replyJson, replySse, post, sleep } from "./helpers.mjs";

test("JSON request is forwarded, alias rewritten, and response relayed", async (t) => {
  const upstream = await startUpstream((req, res, call) => {
    replyJson(res, 200, { id: "chatcmpl-1", model: call.json.model, choices: [] });
  });
  t.after(() => upstream.close());

  const router = await startRouter(
    makeConfig([
      { id: "primary", protocol: "openai", baseUrl: upstream.url, apiKey: "k", models: { "smart-fast": "deepseek-chat" } },
    ]),
  );
  t.after(() => router.shutdown());

  const res = await post(router.url, "/v1/chat/completions", {
    model: "smart-fast",
    messages: [{ role: "user", content: "hi" }],
  });

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/json");
  const body = await res.json();
  assert.equal(body.model, "deepseek-chat");
  assert.equal(upstream.count, 1);
  assert.equal(upstream.calls[0].json.model, "deepseek-chat");
  assert.equal(upstream.calls[0].url, "/v1/chat/completions");
  assert.equal(upstream.calls[0].headers.authorization, "Bearer k");
});

test("unknown model names pass through unchanged", async (t) => {
  const upstream = await startUpstream((req, res) => replyJson(res, 200, { ok: true }));
  t.after(() => upstream.close());

  const router = await startRouter(
    makeConfig([{ id: "p", protocol: "openai", baseUrl: upstream.url, models: { "smart-fast": "x" } }]),
  );
  t.after(() => router.shutdown());

  await post(router.url, "/v1/chat/completions", { model: "gpt-4.1-mini", messages: [] });
  assert.equal(upstream.calls[0].json.model, "gpt-4.1-mini");
});

test("SSE responses stay streaming: headers arrive before the upstream finishes", async (t) => {
  let upstreamFinished = false;
  const upstream = await startUpstream(async (req, res) => {
    await replySse(res, ['data: {"n":1}\n\n', 'data: {"n":2}\n\n', "data: [DONE]\n\n"], { delayMs: 120 });
    upstreamFinished = true;
  });
  t.after(() => upstream.close());

  const router = await startRouter(makeConfig([{ id: "p", protocol: "openai", baseUrl: upstream.url }]));
  t.after(() => router.shutdown());

  const res = await post(router.url, "/v1/chat/completions", { model: "m", stream: true, messages: [] });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /text\/event-stream/);
  assert.equal(upstreamFinished, false, "client got headers while the upstream was still streaming");

  const text = await res.text();
  assert.match(text, /"n":1/);
  assert.match(text, /\[DONE\]/);
  await sleep(20);
  assert.equal(upstreamFinished, true);
});

test("Anthropic route injects x-api-key and keeps the client payload intact", async (t) => {
  const upstream = await startUpstream((req, res, call) => {
    replyJson(res, 200, { type: "message", content: [], model: call.json.model });
  });
  t.after(() => upstream.close());

  const router = await startRouter(
    makeConfig([
      { id: "openai-first", protocol: "openai", baseUrl: "http://127.0.0.1:1" },
      {
        id: "claude",
        protocol: "anthropic",
        baseUrl: upstream.url,
        apiKey: "anthropic-secret",
        models: { "smart-messages": "claude-sonnet-4-5" },
      },
    ]),
  );
  t.after(() => router.shutdown());

  const res = await post(
    router.url,
    "/v1/messages",
    { model: "smart-messages", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
    { authorization: "Bearer client-dummy", "x-api-key": "client-dummy" },
  );

  assert.equal(res.status, 200);
  assert.equal(upstream.count, 1, "only the anthropic provider is eligible");
  assert.equal(upstream.calls[0].headers["x-api-key"], "anthropic-secret");
  assert.equal(upstream.calls[0].headers.authorization, undefined);
  assert.ok(upstream.calls[0].headers["anthropic-version"]);
  assert.equal(upstream.calls[0].json.model, "claude-sonnet-4-5");
  assert.equal((await res.json()).type, "message");
});

test("non-retryable upstream errors are relayed without failover", async (t) => {
  const primary = await startUpstream((req, res) => replyJson(res, 400, { error: { message: "bad tool schema" } }));
  const secondary = await startUpstream((req, res) => replyJson(res, 200, { ok: true }));
  t.after(() => Promise.all([primary.close(), secondary.close()]));

  const router = await startRouter(
    makeConfig([
      { id: "a", protocol: "openai", baseUrl: primary.url },
      { id: "b", protocol: "openai", baseUrl: secondary.url },
    ]),
  );
  t.after(() => router.shutdown());

  const res = await post(router.url, "/v1/chat/completions", { model: "m", messages: [] });
  assert.equal(res.status, 400);
  assert.equal(secondary.count, 0);
  assert.match(JSON.stringify(await res.json()), /bad tool schema/);
});

test("GET /v1/models proxies the first healthy provider", async (t) => {
  const upstream = await startUpstream((req, res) => replyJson(res, 200, { object: "list", data: [{ id: "m1" }] }));
  t.after(() => upstream.close());

  const router = await startRouter(makeConfig([{ id: "p", protocol: "openai", baseUrl: upstream.url }]));
  t.after(() => router.shutdown());

  const res = await fetch(router.url + "/v1/models");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { object: "list", data: [{ id: "m1" }] });
});
