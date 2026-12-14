import http from "node:http";
import { Router, ROUTES } from "./router.mjs";

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const error = new Error("payload too large");
        error.code = "too_large";
        req.destroy();
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
  res.end(text);
}

/**
 * Builds the router + HTTP server. No listening, no signals: embeddable in tests.
 */
export function createApp(config, { logger = () => {} } = {}) {
  const router = new Router(config, { logger });

  const server = http.createServer((req, res) => {
    dispatch(req, res).catch((error) => {
      logger(`[router] internal error: ${error.code || error.name || "unknown"}`);
      if (!res.headersSent) sendJson(res, 500, { error: { type: "internal_error", message: "internal error" } });
      else res.destroy();
    });
  });

  async function dispatch(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (pathname === "/health" && req.method === "GET") return sendJson(res, 200, router.health());
    if (pathname === "/stats" && req.method === "GET") return sendJson(res, 200, router.stats());

    if (!ROUTES.has(pathname)) {
      return sendJson(res, 404, { error: { type: "not_found", message: `no route for ${pathname}` } });
    }

    let body;
    try {
      body = await readBody(req, config.maxBodyBytes);
    } catch (error) {
      if (error.code === "too_large") {
        return sendJson(res, 413, { error: { type: "invalid_request_error", message: "request body too large" } });
      }
      throw error;
    }

    await router.handle(req, res, {
      method: req.method || "POST",
      pathname,
      search: url.search,
      headers: req.headers,
      body,
    });
  }

  return {
    server,
    router,
    listen({ port = config.port, host = config.host } = {}) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const address = server.address();
          resolve({ url: `http://${host}:${address.port}`, port: address.port });
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
