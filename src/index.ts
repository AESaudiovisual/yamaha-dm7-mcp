#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Dm7Client } from "./client.js";
import { Safety, loadSafety } from "./safety.js";
import { createServer, VERSION } from "./server.js";

const env = process.env;
const client = new Dm7Client({
  host: env.DM7_HOST ?? "",
  port: env.DM7_PORT ? Number(env.DM7_PORT) : undefined,
  timeoutMs: env.DM7_TIMEOUT_MS ? Number(env.DM7_TIMEOUT_MS) : undefined,
  log: env.DM7_DEBUG ? (m) => console.error(`[dm7] ${m}`) : undefined,
});
const safety = new Safety(loadSafety(env));
const server = createServer(client, safety, { logFile: env.DM7_LOG_FILE || undefined });

await server.connect(new StdioServerTransport());
console.error(`[dm7] yamaha-dm7-mcp ${VERSION} ready — console ${client.host || "(not set)"}:${client.port}, mode ${safety.cfg.mode}`);

// Connect in the background so feedback (NOTIFY) starts being collected before the first question.
if (client.host) client.ensureConnected().catch((e) => console.error(`[dm7] ${e.message}`));

const shutdown = () => {
  client.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
