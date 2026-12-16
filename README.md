# ontide-llm-router

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![Release v0.1.0](https://img.shields.io/github/v/release/ontide-dev/ontide-llm-router)](https://github.com/ontide-dev/ontide-llm-router/releases/tag/v0.1.0)

**A single local endpoint in front of every LLM you already pay for.**
Transparent OpenAI- and Anthropic-compatible proxy with ordered failover, a circuit breaker, and streaming that stays streaming.

- **Zero dependencies.** Only Node.js built-ins (`node:http`, `node:https`, `node:test`). No install, no build step.
- **Zero translation loss.** Requests and responses are relayed byte-for-byte; we only rewrite `model`.
- **Failover before the first byte.** 402 / 429 / 500 / 502 / 503 / 529, connect and TTFB timeouts are retried on the next provider *before* your client sees anything.
- **Circuit breaker.** A dead provider costs one request, not every request. It recovers by itself.
- **Boring on purpose.** 874 lines of source (634 lines of tests), no plugins, no config language.

```text
Claude Code ─┐
OpenCode ────┼──► 127.0.0.1:4099 ──► [1] deepseek ──► 429 + Retry-After ──► cooldown
Codex ───────┘                  │
                                └──► [2] qwen ──► 200 text/event-stream ──► your client
  next request: [1] stays skipped while cooling, and is retried once it expires
  if every provider is cooling, the soonest-expiring one is tried anyway
  failover stops at the first byte; after that the stream is committed
```

### Why `ontide-llm-router` vs. heavier gateways?

| Dimension | `ontide-llm-router` | LiteLLM Proxy | One-API / New-API |
|---|---|---|---|
| **Runtime & Dependencies** | Node 20+ stdlib only (**0 deps**, no `npm install`) | Python + pip/Docker + optional Postgres/Redis | Go binary/Docker + SQLite/MySQL + Web UI |
| **Protocol Handling** | Byte-for-byte native OpenAI & Anthropic SSE relay | Translates requests across 100+ providers | Multi-channel billing & key-management hub |
| **Failover & Circuit Breaker** | Pre-first-byte retry + `Retry-After` cooldown + anti-deadlock | Configurable router retries & cooldowns | Channel priority & auto-disable |
| **Best Fit** | Local solo-dev / CLI coding agents (Claude Code, OpenCode, Codex) | Multi-team org gateway with spend tracking | Hosted multi-user API reseller / team portal |

---

## 30-second quickstart

```bash
git clone https://github.com/ontide-dev/ontide-llm-router && cd ontide-llm-router
cp router.config.example.json router.config.json

# put your keys in the environment, never in the file
export DEEPSEEK_API_KEY=sk-...
export DASHSCOPE_API_KEY=sk-...
export OPENAI_API_KEY=sk-...          # optional
export ANTHROPIC_API_KEY=sk-ant-...   # optional

node bin/ontide-router.mjs --config router.config.json --port 4099
```

```bash
curl -s localhost:4099/health
curl -s localhost:4099/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"smart-fast","messages":[{"role":"user","content":"ping"}]}'
```

You just sent `smart-fast`. Provider 1 rewrote it to `deepseek-chat` and answered; if it had returned 429, provider 2 would have answered with `qwen-plus` instead — and your client would never know.

> Node 20+ required. No `npm install`. There is nothing to build.

---

## How a request is routed

1. **Path → protocol.** `/v1/chat/completions` and `/v1/responses` go to `protocol: "openai"` providers. `/v1/messages` goes to `protocol: "anthropic"`. `/v1/models` may go to either.
2. **Model → alias.** If the requested name is a key in a provider's `models` map, the provider receives the mapped value (`smart-fast` → `deepseek-chat`). A name that no provider maps is passed through unchanged.
3. **Alias honesty.** If a name is an alias *somewhere*, it is only sent to providers that define it — we never ship `smart-fast` to an API that has never heard of it.
4. **Order.** Candidates are tried in config order, skipping providers whose breaker is open.
5. **Attempt.** Headers are rebuilt with the provider's own credentials. The body is re-serialized only when `model` actually changes.
6. **Verdict.** Retryable → mark the provider, cool it down, go to 2. Non-retryable → relay verbatim and stop.

### What counts as retryable

| Signal | Behaviour |
|---|---|
| `402, 429, 500, 502, 503, 529` | fail over; cooldown = `Retry-After` if present, else `cooldownSec` |
| connect timeout, no response (TTFB) timeout | fail over |
| `ECONNREFUSED`, `ECONNRESET`, DNS failure | fail over |
| `400, 401, 403, 404, 422, …` | relayed to the client as-is — a bad request is your bug, not the provider's |

**The failover window closes at the first upstream response header.** Once a byte has been written to your client the response is committed; if the upstream dies mid-stream the stream ends rather than restarting under a different model.

**Anti-deadlock.** If every candidate is cooling down, the router still tries the one whose cooldown expires first instead of returning an instant error.

---

## Config reference

```json
{
  "host": "127.0.0.1",
  "port": 4099,
  "cooldownSec": 60,
  "maxCooldownSec": 600,
  "anthropicVersion": "2023-06-01",
  "maxBodyBytes": 10485760,
  "timeoutMs": { "connect": 5000, "ttfb": 30000 },
  "providers": [
    {
      "id": "deepseek",
      "protocol": "openai",
      "baseUrl": "https://api.deepseek.com",
      "apiKey": "${DEEPSEEK_API_KEY}",
      "models": { "smart-fast": "deepseek-chat" },
      "headers": { "x-custom": "value" }
    }
  ]
}
```

| Field | Default | Meaning |
|---|---|---|
| `host` | `127.0.0.1` | bind address. Keep it loopback: this process holds your keys. |
| `port` | `4099` | listen port (`--port` overrides) |
| `cooldownSec` | `60` | breaker cooldown after a retryable failure |
| `maxCooldownSec` | `600` | cap for a `Retry-After` header |
| `timeoutMs.connect` | `5000` | TCP connect budget per attempt |
| `timeoutMs.ttfb` | `30000` | time allowed before the first response byte |
| `maxBodyBytes` | `10 MiB` | request size cap |
| `anthropicVersion` | `2023-06-01` | `anthropic-version` sent to Anthropic providers |
| `providers[].id` | — | stable, unique, shown in `/stats` |
| `providers[].protocol` | — | `openai` or `anthropic` |
| `providers[].baseUrl` | — | absolute URL, no trailing slash needed |
| `providers[].apiKey` | `""` | supports `${ENV}` / `${ENV:-fallback}` |
| `providers[].models` | `{}` | alias → upstream model id |
| `providers[].headers` | `{}` | extra headers; values support `${ENV}` |

**Environment variables.** Placeholders are expanded at load time. A missing variable does **not** crash the router: that provider starts without a credential and the CLI prints which variables were unset. Keys are never written back to disk, never logged, and never appear in `/stats`.

---

## Drop-in

### Claude Code

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:4099
export ANTHROPIC_AUTH_TOKEN=local-router   # any non-empty value; the router injects the real key
claude
```

`/v1/messages` is forwarded to your `protocol: "anthropic"` providers in order, with `x-api-key` and `anthropic-version` set by the router.

### OpenCode

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "ontide": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "ontide-router",
      "options": { "baseURL": "http://127.0.0.1:4099/v1" },
      "models": {
        "smart-fast": { "name": "smart-fast (auto-failover)" },
        "smart-deep": { "name": "smart-deep (auto-failover)" }
      }
    }
  }
}
```

Adjust to your OpenCode version's provider schema; the only thing that matters is `baseURL` ending in `/v1`.

### Codex CLI

```toml
# ~/.codex/config.toml
model = "smart-fast"
model_provider = "ontide"

[model_providers.ontide]
name = "ontide-router"
base_url = "http://127.0.0.1:4099/v1"
env_key = "ONTIDE_ROUTER_KEY"
wire_api = "responses"   # use "chat" for /v1/chat/completions
```

```bash
export ONTIDE_ROUTER_KEY=local-placeholder
```

### Any OpenAI-compatible SDK

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:4099/v1", api_key="local-placeholder")
client.chat.completions.create(model="smart-fast", messages=[{"role": "user", "content": "ping"}])
```

---

## Cost tiering (the legal kind)

Put the cheapest provider first and the strongest one last. The router only pays for the stronger model when the cheaper one actually fails:

```text
[1] local ollama        $0
[2] deepseek-chat       $
[3] qwen-plus           $$
[4] gpt-4.1             $$$
```

- A `429` on the cheap tier costs you one cheap request, then the next tier answers — instead of your client retrying the same rate-limited endpoint five times.
- The breaker keeps a flapping provider out of the rotation for the cooldown window, which is where surprise bills come from.
- `/stats` gives you `failovers` and `avgTtfbMs` per provider, so tiering decisions are measured, not guessed.

This is **multi-provider failover and cost routing**, using one account per provider and respecting each provider's rate limits and terms. It is not a quota-evasion tool: no multi-account farming, no key pools, no header spoofing.

---

## Observability

```bash
curl -s localhost:4099/health
# {"ok":true,"uptimeSec":42,"healthyProviders":3,"totalProviders":4}

curl -s localhost:4099/stats
```

```json
{
  "uptimeSec": 42,
  "requests": 128,
  "failovers": 7,
  "providers": [
    {
      "id": "deepseek",
      "protocol": "openai",
      "requests": 64,
      "successes": 61,
      "failovers": 3,
      "clientErrors": 0,
      "lastError": "upstream HTTP 429",
      "cooldownRemainingSec": 0,
      "avgTtfbMs": 412,
      "available": true
    }
  ]
}
```

`ok` is `false` only when every provider is cooling down. `lastError` is a fixed, self-built string (`upstream HTTP 429`, `no response within 30000ms`, `ECONNREFUSED`) — never an upstream body, never a header, never a key.

---

## What this is not

- **Not a translator.** An Anthropic request is not converted into OpenAI Chat Completions. Configure `protocol: "anthropic"` providers for `/v1/messages`.
- **Not a load balancer.** Order is priority, not round-robin; a healthy first provider always wins.
- **Not stateful across restarts.** Counters and cooldowns live in memory.
- **Not authenticated.** Bind it to `127.0.0.1`. Anything that can reach the port can spend your credits.

---

## Tests

```bash
npm test        # 27 tests, ~0.5s, no network, no keys
```

Covered: JSON and SSE passthrough (headers arrive mid-stream), alias rewriting, credential replacement, failover on `429` with `Retry-After`, `503`, TTFB timeout, `ECONNREFUSED`, green-path 400 pass-through, breaker skip / auto-recover / all-cooling last resort, `/health`, `/stats` shape, secret non-leakage, config validation, `Retry-After` parsing, breaker maths.

---

## License

MIT. See [LICENSE](./LICENSE).

---

# 中文说明

**一个本地端口，接管你所有的模型供应商。**
OpenAI / Anthropic 双协议透明代理，按优先级自动故障转移，带熔断，流式输出不降级。

## 它解决什么

- 便宜的先上，贵的兜底。403/429/5xx 或超时，**在客户端收到第一个字节之前**就换下一个供应商。
- 死掉的供应商只让你损失一次请求，之后自动进入冷却，冷却结束再回来。
- 全程零依赖、零构建、零安装，只有一个 Node 进程。

## 30 秒上手

```bash
cp router.config.example.json router.config.json
export DEEPSEEK_API_KEY=sk-...
node bin/ontide-router.mjs --config router.config.json --port 4099
curl -s localhost:4099/health
```

把任意 OpenAI 兼容客户端的 `baseURL` 指到 `http://127.0.0.1:4099/v1`，模型名写别名（例如 `smart-fast`），路由会按供应商分别改写。

## 关键语义

| 情况 | 行为 |
|---|---|
| `402 / 429 / 500 / 502 / 503 / 529` | 换下一个；冷却时间优先用 `Retry-After`，否则用 `cooldownSec` |
| 连接超时 / 首字节超时 / `ECONNREFUSED` | 换下一个 |
| `400 / 401 / 404 / 422` | 原样返回，不重试（这是请求本身的问题） |
| 客户端已收到字节 | 不再切换，只结束当前流 |
| 所有供应商都在冷却 | 仍然挑「最早解冻」的那个试一次，避免死锁 |

## 成本分层（合规）

按「本地 → 便宜 → 中等 → 最强」排序，用同一批账号，遵守各家条款与限流。这是多供应商容灾 + 成本路由，不是多账号刷额度。

## 安全

- 默认只监听 `127.0.0.1`。这个进程持有你的真实密钥，别把端口暴露出去。
- 密钥只从环境变量读取，不落盘、不打日志、不出现在 `/stats`。
- `/stats` 里的 `lastError` 是路由器自己拼的固定字符串（例如 `upstream HTTP 429`），不会带回上游响应体。

## 测试

```bash
npm test   # 27 个用例：JSON / SSE 透传、429+Retry-After、503、超时、熔断跳过与恢复、别名改写、密钥不泄露、配置校验
```

MIT License。
