#!/usr/bin/env bun
import { loadWorkerConfig, USAGE } from "./config.ts";
import { configureLogging, log } from "./log.ts";
import { piVersion, Worker } from "./worker.ts";

const result = loadWorkerConfig(Bun.argv.slice(2), process.env);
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

const version = await piVersion(config.piBin);
log.info("worker.starting", {
  name: config.name,
  piVersion: version,
  allowedDirs: config.allowedDirs,
});
const worker = new Worker(config, version);
worker.start();

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) {
    return;
  }
  stopping = true;
  log.info("worker.stopping", { signal });
  await worker.stop();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
