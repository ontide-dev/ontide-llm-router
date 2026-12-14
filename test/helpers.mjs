import http from "node:http";
import { normalizeConfig } from "../src/config.mjs";
import { createApp } from "../src/server.mjs";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Local fake provider. Records every request it receives. */
export async function startUpstream(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try {
        json = raw ? JSON.parse(raw) : null;
      } catch {
        json = null;
      }
      calls.push({ method: req.method, url: req.url, headers: req.headers, raw, json });
      Promise.resolve(handler(req, res, calls.at(-1))).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    get count() {
      return calls.length;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export function replyJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

export async function replySse(res, chunks, { delayMs = 0 } = {}) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const chunk of chunks) {
    res.write(chunk);
    if (delayMs > 0) await sleep(delayMs);
  }
  res.end();
}

export function makeConfig(providers, overrides = {}) {
  return normalizeConfig({ providers, ...overrides }, {});
}

export async function startRouter(config) {
  const app = createApp(config, { logger: () => {} });
  const { url } = await app.listen({ port: 0, host: "127.0.0.1" });
  return {
    ...app,
    url,
    async shutdown() {
      app.server.closeAllConnections?.();
      await app.close();
    },
  };
}

export function post(url, path, body, headers = {}) {
  return fetch(url + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

export function get(url, path) {
  return fetch(url + path);
}
