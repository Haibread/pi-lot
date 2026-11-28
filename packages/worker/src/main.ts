#!/usr/bin/env bun
import { samePiVersion } from "@pi-lot/protocol/pi";
import { loadWorkerConfig, USAGE } from "./config.ts";
import { loadIdentity } from "./identity.ts";
import { configureLogging, log } from "./log.ts";
import { PI_VERSION } from "./pi.ts";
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
const identity = loadIdentity(config.stateDir);
log.info("worker.starting", {
  name: config.name,
  piVersion: version,
  allowedDirs: config.allowedDirs,
});
if (!samePiVersion(version, PI_VERSION)) {
  log.warning("worker.pi_version_mismatch", { piVersion: version, expected: PI_VERSION });
}
log.info("worker.identity", { code: identity.code });
const worker = new Worker(config, version, identity);
worker.start();

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) {
    return;
  }
  stopping = true;
  log.info("worker.stopping", { signal });
  await worker.drainAndStop();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
