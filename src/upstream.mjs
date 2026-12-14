import http from "node:http";
import https from "node:https";

export const RETRYABLE_STATUS = new Set([402, 429, 500, 502, 503, 529]);

export class UpstreamError extends Error {
  constructor(kind, message, { status = null, retryAfterSec = null } = {}) {
    super(message);
    this.name = "UpstreamError";
    this.kind = kind;
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

/** Retry-After is either delta-seconds or an HTTP date. */
export function parseRetryAfter(value) {
  if (value === undefined || value === null || value === "") return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const at = Date.parse(String(value));
  if (Number.isFinite(at)) return Math.max(0, (at - Date.now()) / 1000);
  return null;
}

/**
 * Sends one request upstream and resolves as soon as response headers arrive.
 * The body is NOT consumed: the caller relays it (or drains it) so streaming
 * stays streaming.
 */
export function sendUpstream({ provider, path, method, headers, body, timeouts }) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(provider.baseUrl + path);
    } catch {
      reject(new UpstreamError("config", "provider baseUrl is invalid"));
      return;
    }

    const transport = url.protocol === "https:" ? https : http;
    const started = performance.now();
    let settled = false;
    let connectTimer = null;
    let ttfbTimer = null;

    const clearTimers = () => {
      if (connectTimer) clearTimeout(connectTimer);
      if (ttfbTimer) clearTimeout(ttfbTimer);
      connectTimer = null;
      ttfbTimer = null;
    };

    const req = transport.request(
      url,
      { method, headers, timeout: 0 },
      (res) => {
        if (settled) return;
        settled = true;
        clearTimers();
        resolve({ res, ttfbMs: Math.round(performance.now() - started) });
      },
    );

    const abort = (error) => {
      if (settled) return;
      settled = true;
      clearTimers();
      req.destroy();
      reject(error);
    };

    connectTimer = setTimeout(
      () => abort(new UpstreamError("connect_timeout", `connect timeout after ${timeouts.connect}ms`)),
      timeouts.connect,
    );

    req.on("socket", (socket) => {
      const armTtfb = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        ttfbTimer = setTimeout(
          () => abort(new UpstreamError("ttfb_timeout", `no response within ${timeouts.ttfb}ms`)),
          timeouts.ttfb,
        );
      };
      if (socket.connecting) socket.once("connect", armTtfb);
      else armTtfb();
    });

    req.on("error", (error) => abort(new UpstreamError("network", error.code || "network error")));

    if (body && body.length > 0) req.write(body);
    req.end();
  });
}
