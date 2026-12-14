#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { loadConfig, ConfigError } from "../src/config.mjs";
import { createApp } from "../src/server.mjs";

const HELP = `ontide-router — lightweight local LLM failover router

Usage:
  node bin/ontide-router.mjs --config router.config.json [--port 4099] [--host 127.0.0.1]

Options:
  -c, --config <path>  Config file (default: ./router.config.json)
  -p, --port <n>       Override the port from the config
  -H, --host <addr>    Override the bind address (default: 127.0.0.1)
  -q, --quiet          Only log startup and errors
  -v, --version        Print the version
  -h, --help           Show this help

Routes:
  POST /v1/chat/completions   OpenAI-compatible
  POST /v1/responses          OpenAI-compatible
  POST /v1/messages           Anthropic-compatible
  GET  /v1/models             Proxied catalogue (config fallback)
  GET  /health  /stats        Observability
`;

async function version() {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  return pkg.version;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        config: { type: "string", short: "c", default: "./router.config.json" },
        port: { type: "string", short: "p" },
        host: { type: "string", short: "H" },
        quiet: { type: "boolean", short: "q", default: false },
        version: { type: "boolean", short: "v", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: false,
    });
  } catch (error) {
    console.error(`ontide-router: ${error.message}`);
    console.error("Run with --help for usage.");
    process.exit(2);
  }

  const args = parsed.values;
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  if (args.version) {
    console.log(await version());
    return;
  }

  let config;
  try {
    config = await loadConfig(args.config);
  } catch (error) {
    console.error(`ontide-router: ${error instanceof ConfigError ? error.message : error.message}`);
    console.error(`  config: ${args.config}`);
    process.exit(2);
  }

  if (args.port !== undefined) {
    const port = Number(args.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      console.error("ontide-router: --port must be an integer between 0 and 65535");
      process.exit(2);
    }
    config = { ...config, port };
  }
  if (args.host !== undefined) config = { ...config, host: args.host };

  const log = args.quiet ? () => {} : (line) => console.log(line);
  const app = createApp(config, { logger: log });

  const { url, port } = await app.listen();
  console.log(`ontide-router v${await version()} listening on ${url}`);
  console.log(`  providers: ${config.providers.map((p) => `${p.id}(${p.protocol})`).join(" -> ")}`);
  for (const provider of config.providers) {
    if (!provider.apiKey) console.log(`  note: provider "${provider.id}" has no apiKey (fine for local models)`);
  }
  if (config.missingEnv.length > 0) {
    console.log(`  note: unset env vars: ${config.missingEnv.join(", ")} (those providers start without credentials)`);
  }
  console.log(`  health: ${url}/health   stats: ${url}/stats`);

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(`\nontide-router: ${signal} received, closing on port ${port}`);
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error(`ontide-router: ${error.message}`);
  process.exit(1);
});
