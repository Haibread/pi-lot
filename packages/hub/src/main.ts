#!/usr/bin/env bun
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createHubAgent } from "./agent.ts";
import { loadHubConfig, USAGE } from "./config.ts";
import { Hub } from "./hub.ts";
import { configureLogging, log } from "./log.ts";
import { Registry } from "./registry.ts";
import { startServer } from "./server.ts";

const result = loadHubConfig(Bun.argv.slice(2), process.env);
if (result.kind === "help") {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}
if (result.kind === "error") {
  process.stderr.write(`${result.message}\n\n${USAGE}\n`);
  process.exit(2);
}
const { config } = result;
await configureLogging(config.logLevel, config.logFormat);

const modelRuntime = await ModelRuntime.create();
const [provider = "", ...rest] = config.model.split("/");
const model = modelRuntime.getModel(provider, rest.join("/"));
if (!model) {
  log.fatal("model.unknown", { model: config.model });
  process.exit(2);
}

// The hub session reads no files: it runs in an empty directory of its own.
const cwd = mkdtempSync(join(tmpdir(), "pi-lot-hub-"));
const registry = new Registry();
const agent = await createHubAgent({ registry, cwd, modelRuntime, model });
const hub = new Hub({ registry, agent });
const server = startServer({
  hub,
  host: config.host,
  port: config.port,
  workerToken: config.workerToken,
});
log.info("hub.listening", { url: server.url.href });

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) {
    return;
  }
  stopping = true;
  log.info("hub.stopping", { signal });
  await server.stop();
  await hub.idle();
  agent.dispose();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
