#!/usr/bin/env bun
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createHubAgent } from "./agent.ts";
import { Archive } from "./archive.ts";
import { Auth } from "./auth.ts";
import { Backup } from "./backup.ts";
import { Budget } from "./budget.ts";
import { DiscordChannel } from "./channels/discord.ts";
import { DiscordJsGateway } from "./channels/discord-js.ts";
import { loadHubConfig, USAGE } from "./config.ts";
import { Hub } from "./hub.ts";
import { configureLogging, log } from "./log.ts";
import { Memory } from "./memory.ts";
import { POLICY_FILE } from "./policy.ts";
import { Proposals } from "./proposals.ts";
import { runRecover } from "./recovery.ts";
import { Registry } from "./registry.ts";
import { Router } from "./routing.ts";
import { startServer } from "./server.ts";
import { loadSettings } from "./settings.ts";
import { MistralSpeech } from "./speech.ts";
import { buildStatus, runStatus, startStatusServer, statusSocketPath } from "./status.ts";
import { Store } from "./store.ts";
import { Terminals } from "./terminals.ts";
import { Voice } from "./voice.ts";
import { WaitingRequests } from "./waiting.ts";
import { Workstations } from "./workstations.ts";

if (Bun.argv[2] === "status") {
  process.exit(await runStatus(Bun.argv.slice(3), process.env));
}
if (Bun.argv[2] === "recover") {
  process.exit(await runRecover(Bun.argv.slice(3), process.env));
}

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

let memory: Memory;
try {
  memory = await Memory.open(config.memoryDir, { configFile: config.configFile });
} catch (error) {
  log.fatal("memory.unavailable", { dir: config.memoryDir, error });
  process.exit(2);
}
const loaded = loadSettings(config.configFile, memory.dir);
if (!loaded.ok) {
  log.fatal("config.invalid", { error: loaded.error });
  process.exit(2);
}
const { settings } = loaded;
log.info("config.loaded", {
  configFile: config.configFile,
  memoryDir: memory.dir,
  projects: settings.projects.length,
  rulesFile: settings.rulesFile,
});

const modelRuntime = await ModelRuntime.create();
const [provider = "", ...rest] = config.model.split("/");
const model = modelRuntime.getModel(provider, rest.join("/"));
if (!model) {
  log.fatal("model.unknown", { model: config.model });
  process.exit(2);
}

// The hub session reads no files: it runs in an empty directory of its own.
const cwd = mkdtempSync(join(tmpdir(), "pi-lot-hub-"));
const store = new Store(join(config.stateDir, "hub.db"));
const registry = new Registry({ persistence: store });
const budget = new Budget(store);
budget.configure(settings.limits);
const waiting = new WaitingRequests({ persistence: store, hours: settings.waitHours });
const router = new Router(registry, settings.projects, budget, waiting);
const archive = new Archive(store, { retentionDays: settings.retentionDays });
archive.purge();
// Nothing else ages the archive between reloads.
const purgeTimer = setInterval(() => archive.purge(), 3_600_000);
purgeTimer.unref();
const backup = new Backup({ source: store, onFailure: (text) => hub.alert(text) });
backup.configure(settings.backup);
// A day is long: the hour only bounds how late a missed backup is retried.
const backupTimer = setInterval(() => void backup.runIfDue(), 3_600_000);
backupTimer.unref();
void backup.runIfDue();
const proposals = new Proposals({
  configFile: config.configFile,
  memoryDir: memory.dir,
  registry,
  waiting,
  journal: store,
});
const agent = await createHubAgent({
  router,
  memory,
  archive,
  proposals,
  rules: settings.rules,
  cwd,
  modelRuntime,
  model,
});
const voice = config.voice
  ? new Voice({ speech: new MistralSpeech({ ...config.voice }) })
  : undefined;
log.info(voice ? "voice.on" : "voice.off", {
  ...(config.voice
    ? { transcriptionModel: config.voice.transcriptionModel, speechModel: config.voice.speechModel }
    : { reason: "PI_LOT_MISTRAL_API_KEY is not set" }),
});
const hub = new Hub({
  router,
  agent,
  memory,
  configFile: config.configFile,
  history: store,
  proposals,
  publicUrl: config.publicUrl,
  archive,
  rotation: settings.rotation,
  backup,
  ...(voice ? { voice } : {}),
  policy: {
    file: settings.policy,
    projects: settings.projects,
    version: await memory.version(POLICY_FILE),
  },
});
// Quiet hours end by the clock: nothing else tells the hub to deliver what they held.
const quietTimer = setInterval(() => hub.releaseNotices(), 30_000);
quietTimer.unref();
// Idleness is the absence of a message, so nothing but the clock can notice it.
const rotationTimer = setInterval(() => hub.rotateIfIdle(), 60_000);
rotationTimer.unref();
// A request expires, and the budget resets at midnight, with no event to say so.
const waitingTimer = setInterval(() => hub.checkWaiting(), 60_000);
waitingTimer.unref();
const publicOrigin = new URL(config.publicUrl).origin;
const auth = new Auth({ store, origin: publicOrigin, rpID: new URL(config.publicUrl).hostname });
const inboundQueued = new Map<string, number>();
const workstations = new Workstations(store);
const server = startServer({
  hub,
  auth,
  host: config.host,
  port: config.port,
  publicOrigin,
  workstations,
  terminals: new Terminals({ store }),
  link: store.link,
  inboundQueued,
});
const statusServer = startStatusServer(
  statusSocketPath(config.stateDir),
  () => buildStatus({ hub, workstations, link: store.link, inboundQueued }),
  () => `${config.publicUrl}/#setup=${auth.issueRecoveryToken()}`,
);
log.info("hub.listening", { url: server.url.href, publicUrl: config.publicUrl });
if (auth.setupToken !== null) {
  // The fragment never reaches a server log or a Referer header.
  log.warning("auth.setup", {
    message: "No passkey is registered yet. Open this link once to register yours.",
    url: `${config.publicUrl}/#setup=${auth.setupToken}`,
  });
}

// A Discord that cannot be reached leaves the hub running for the web interface, and is retried.
const discord = config.discord
  ? new DiscordChannel({
      hub,
      gateway: new DiscordJsGateway(config.discord.token),
      ownerId: config.discord.ownerId,
      channelIds: config.discord.channelIds,
      threadStore: store,
      publicUrl: config.publicUrl,
      onStatus: (available) => hub.channelStatus("Discord", available),
    })
  : null;
void discord?.connect();

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) {
    return;
  }
  stopping = true;
  log.info("hub.stopping", { signal });
  clearInterval(quietTimer);
  clearInterval(purgeTimer);
  clearInterval(rotationTimer);
  clearInterval(waitingTimer);
  clearInterval(backupTimer);
  await server.stop();
  await statusServer.stop();
  await hub.idle();
  await discord?.stop();
  agent.dispose();
  store.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
