import { Breaker } from "./breaker.mjs";
import { sendUpstream, UpstreamError, RETRYABLE_STATUS, parseRetryAfter } from "./upstream.mjs";

/** Incoming path -> provider protocol needed to serve it ("any" = either). */
export const ROUTES = new Map([
  ["/v1/chat/completions", "openai"],
  ["/v1/responses", "openai"],
  ["/v1/messages", "anthropic"],
  ["/v1/models", "any"],
]);

const HOP_BY_HOP_REQUEST = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  // credentials are always replaced by the provider's own
  "authorization",
  "x-api-key",
  "anthropic-version",
]);

const HOP_BY_HOP_RESPONSE = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export class Router {
  #config;
  #breaker;
  #logger;
  #startedAt = Date.now();
  #totals = { requests: 0, failovers: 0 };
  #providers = new Map();

  constructor(config, { logger = () => {} } = {}) {
    this.#config = config;
    this.#logger = logger;
    this.#breaker = new Breaker({
      cooldownSec: config.cooldownSec,
      maxCooldownSec: config.maxCooldownSec,
    });
    for (const provider of config.providers) {
      this.#providers.set(provider.id, {
        id: provider.id,
        protocol: provider.protocol,
        requests: 0,
        successes: 0,
        failovers: 0,
        clientErrors: 0,
        ttfbSamples: 0,
        ttfbTotal: 0,
      });
    }
  }

  get breaker() {
    return this.#breaker;
  }

  #stats(provider) {
    return this.#providers.get(provider.id);
  }

  /** Providers that can serve `model`, in priority order with the rewritten name. */
  candidates(protocol, model) {
    const out = [];
    for (const provider of this.#config.providers) {
      if (protocol !== "any" && provider.protocol !== protocol) continue;

      let mapped = null;
      if (model !== null && model !== undefined) {
        if (provider.models[model] !== undefined) mapped = provider.models[model];
        else if (this.#config.aliases.has(model)) continue; // alias this provider cannot serve
        else mapped = model; // plain model name: pass through
      }
      out.push({ provider, model: mapped });
    }
    return out;
  }

  /** First available candidate, else the one whose cooldown ends soonest. */
  #pick(candidates, tried) {
    const untried = candidates.filter((c) => !tried.has(c.provider.id));
    if (untried.length === 0) return null;
    for (const candidate of untried) {
      if (this.#breaker.isAvailable(candidate.provider.id)) return candidate;
    }
    const soonest = this.#breaker.soonest(untried.map((c) => c.provider.id));
    return untried.find((c) => c.provider.id === soonest) || untried[0];
  }

  #outboundHeaders(provider, incoming, bodyLength) {
    const headers = {};
    for (const [name, value] of Object.entries(incoming)) {
      const key = name.toLowerCase();
      if (HOP_BY_HOP_REQUEST.has(key)) continue;
      headers[key] = value;
    }

    if (provider.protocol === "anthropic") {
      if (provider.apiKey) headers["x-api-key"] = provider.apiKey;
      headers["anthropic-version"] = provider.headers["anthropic-version"] || this.#config.anthropicVersion;
    } else if (provider.apiKey) {
      headers["authorization"] = `Bearer ${provider.apiKey}`;
    }

    Object.assign(headers, provider.headers);

    if (bodyLength > 0) {
      headers["content-length"] = String(bodyLength);
      if (!headers["content-type"]) headers["content-type"] = "application/json";
    }
    return headers;
  }

  #fail(provider, message, retryAfterSec = null) {
    const state = this.#stats(provider);
    state.failovers += 1;
    this.#breaker.failure(provider.id, { retryAfterSec, message });
    this.#logger(`[router] provider=${provider.id} failed: ${message}${retryAfterSec !== null ? ` (retry-after ${retryAfterSec}s)` : ""}`);
  }

  async handle(clientReq, clientRes, { method, pathname, search, headers, body }) {
    const protocol = ROUTES.get(pathname);
    const started = performance.now();

    let payload = null;
    let requestedModel = null;
    if (body && body.length > 0) {
      const contentType = String(headers["content-type"] || "");
      if (contentType === "" || contentType.includes("json")) {
        try {
          payload = JSON.parse(body.toString("utf8"));
        } catch {
          this.#sendError(clientRes, protocol, 400, "request body is not valid JSON");
          return { status: 400 };
        }
        if (payload && typeof payload.model === "string") requestedModel = payload.model;
      }
    }

    const candidates = this.candidates(protocol, requestedModel);
    if (candidates.length === 0) {
      this.#sendError(clientRes, protocol, 503, "no configured provider can serve this model");
      return { status: 503 };
    }

    const tried = new Set();
    let attempts = 0;
    let lastMessage = "no provider available";
    const target = pathname + (search || "");

    for (;;) {
      const candidate = this.#pick(candidates, tried);
      if (!candidate) break;
      tried.add(candidate.provider.id);
      attempts += 1;

      const { provider } = candidate;
      const state = this.#stats(provider);
      state.requests += 1;
      this.#totals.requests += 1;

      const outboundBody =
        candidate.model !== null && payload ? Buffer.from(JSON.stringify({ ...payload, model: candidate.model })) : body;
      const outboundHeaders = this.#outboundHeaders(provider, headers, outboundBody ? outboundBody.length : 0);

      let upstream;
      try {
        upstream = await sendUpstream({
          provider,
          path: target,
          method,
          headers: outboundHeaders,
          body: outboundBody,
          timeouts: this.#config.timeoutMs,
        });
      } catch (error) {
        if (!(error instanceof UpstreamError)) throw error;
        lastMessage = error.message;
        this.#fail(provider, error.message);
        continue;
      }

      const status = upstream.res.statusCode || 502;

      if (RETRYABLE_STATUS.has(status)) {
        upstream.res.resume(); // drain so the socket can be reused
        const retryAfter = parseRetryAfter(upstream.res.headers["retry-after"]);
        lastMessage = `upstream HTTP ${status}`;
        this.#fail(provider, lastMessage, retryAfter);
        continue;
      }

      // The provider answered, so it is healthy again (even for a client error).
      this.#breaker.success(provider.id);
      if (status >= 400) state.clientErrors += 1;
      else {
        state.successes += 1;
        state.ttfbSamples += 1;
        state.ttfbTotal += upstream.ttfbMs;
      }

      this.#relay(upstream.res, clientRes);

      const elapsed = Math.round(performance.now() - started);
      this.#logger(
        `[router] ${method} ${pathname} model=${requestedModel ?? "-"} -> provider=${provider.id} status=${status} ${elapsed}ms`,
      );
      this.#totals.failovers += Math.max(0, attempts - 1);
      return { provider: provider.id, status };
    }

    this.#totals.failovers += Math.max(0, attempts - 1);
    this.#sendError(clientRes, protocol, 502, `all providers failed after ${attempts} attempt(s): ${lastMessage}`);
    return { status: 502 };
  }

  #relay(upstreamRes, clientRes) {
    if (clientRes.headersSent) {
      upstreamRes.destroy();
      return;
    }
    const headers = {};
    for (const [name, value] of Object.entries(upstreamRes.headers)) {
      if (HOP_BY_HOP_RESPONSE.has(name.toLowerCase())) continue;
      headers[name] = value;
    }
    clientRes.writeHead(upstreamRes.statusCode || 502, headers);
    clientRes.flushHeaders?.();

    upstreamRes.on("error", () => clientRes.destroy());
    clientRes.on("close", () => {
      if (!clientRes.writableEnded) upstreamRes.destroy();
    });
    upstreamRes.pipe(clientRes);
  }

  #sendError(res, protocol, status, message) {
    if (res.headersSent) {
      res.end();
      return;
    }
    const type = status === 400 ? "invalid_request_error" : "api_error";
    const body =
      protocol === "anthropic"
        ? { type: "error", error: { type, message } }
        : { error: { type: status === 400 ? "invalid_request_error" : "upstream_unavailable", message } };
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
    res.end(text);
  }

  health() {
    const providers = this.#config.providers;
    const healthy = providers.filter((p) => this.#breaker.isAvailable(p.id)).length;
    return {
      ok: healthy > 0,
      uptimeSec: Math.floor((Date.now() - this.#startedAt) / 1000),
      healthyProviders: healthy,
      totalProviders: providers.length,
    };
  }

  stats() {
    return {
      uptimeSec: Math.floor((Date.now() - this.#startedAt) / 1000),
      requests: this.#totals.requests,
      failovers: this.#totals.failovers,
      providers: this.#config.providers.map((provider) => {
        const state = this.#stats(provider);
        return {
          id: state.id,
          protocol: state.protocol,
          requests: state.requests,
          successes: state.successes,
          failovers: state.failovers,
          clientErrors: state.clientErrors,
          lastError: this.#breaker.lastError(provider.id),
          cooldownRemainingSec: this.#breaker.remainingSec(provider.id),
          avgTtfbMs: state.ttfbSamples > 0 ? Math.round(state.ttfbTotal / state.ttfbSamples) : null,
          available: this.#breaker.isAvailable(provider.id),
        };
      }),
    };
  }

  /** Local catalogue used when every upstream fails to answer /v1/models. */
  modelCatalog() {
    const seen = new Map();
    for (const provider of this.#config.providers) {
      for (const [alias, target] of Object.entries(provider.models)) {
        if (!seen.has(alias)) seen.set(alias, target);
      }
    }
    return {
      object: "list",
      data: [...seen.entries()].map(([id, target]) => ({ id, object: "model", owned_by: "ontide-router", target })),
    };
  }
}
