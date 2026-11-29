#!/usr/bin/env bun
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createHubAgent } from "./agent.ts";
import { Auth } from "./auth.ts";
import { DiscordChannel } from "./channels/discord.ts";
import { DiscordJsGateway } from "./channels/discord-js.ts";
import { loadHubConfig, USAGE } from "./config.ts";
import { Hub } from "./hub.ts";
import { isolateHubProcess } from "./isolation.ts";
import { configureLogging, log } from "./log.ts";
import { CHECKED_BRIDGE, isUncheckedBridge, loadProviderExtensions } from "./providers.ts";
import { Registry } from "./registry.ts";
import { startServer } from "./server.ts";
import { MistralSpeech } from "./speech.ts";
import { Store } from "./store.ts";
import { Terminals } from "./terminals.ts";
import { Voice } from "./voice.ts";
import { Workstations } from "./workstations.ts";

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

// The hub session reads no files: it runs in an empty directory of its own.
const cwd = isolateHubProcess(config.claudeConfigDir);

const modelRuntime = await ModelRuntime.create();
const extensions = await loadProviderExtensions(config.providerExtensions, modelRuntime, cwd);
if (!extensions.ok) {
  log.fatal("extension.refused", { error: extensions.error });
  process.exit(2);
}
for (const extension of extensions.value) {
  log.info("extension.loaded", { ...extension });
  if (isUncheckedBridge(extension)) {
    log.warning("extension.unchecked", {
      path: extension.path,
      version: extension.package?.version,
      checked: CHECKED_BRIDGE.version,
      message:
        "the hub's isolation of Claude Code is checked against another pi-claude-bridge version",
    });
  }
}
if (config.claudeConfigDir !== null) {
  log.info("extension.claude_config_dir", { dir: config.claudeConfigDir });
}
const [provider = "", ...rest] = config.model.split("/");
const model = modelRuntime.getModel(provider, rest.join("/"));
if (!model) {
  log.fatal("model.unknown", { model: config.model });
  process.exit(2);
}

const store = new Store(join(config.stateDir, "hub.db"));
const registry = new Registry({ persistence: store });
const agent = await createHubAgent({ registry, cwd, modelRuntime, model });
const voice = config.voice
  ? new Voice({ speech: new MistralSpeech({ ...config.voice }) })
  : undefined;
log.info(voice ? "voice.on" : "voice.off", {
  ...(config.voice
    ? { transcriptionModel: config.voice.transcriptionModel, speechModel: config.voice.speechModel }
    : { reason: "PI_LOT_MISTRAL_API_KEY is not set" }),
});
const hub = new Hub({ registry, agent, ...(voice ? { voice } : {}) });
const publicOrigin = new URL(config.publicUrl).origin;
const auth = new Auth({ store, origin: publicOrigin, rpID: new URL(config.publicUrl).hostname });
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
  devNoAuth: config.devNoAuth,
});
log.info("hub.listening", { url: server.url.href, publicUrl: config.publicUrl });
if (config.devNoAuth) {
  log.warning("auth.disabled", {
    message:
      "--dev-no-auth: no passkey, no terminal token. Any program on this machine can drive the hub, and so run commands on its workstations.",
  });
} else if (auth.setupToken !== null) {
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
  await server.stop();
  await hub.idle();
  await discord?.stop();
  agent.dispose();
  store.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
