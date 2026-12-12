import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { PiAgent } from "./agent.ts";
import { ApiServer } from "./api.ts";
import { Bot } from "./bot.ts";
import { loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { MatrixClient } from "./matrix.ts";
import { loadAgentRules } from "./prompts.ts";
import { BotState } from "./state.ts";

const SYNC_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 5_000;
// Leaves time, within Compose's 30 s, to report the runs it aborts.
const GRACE_PERIOD_MS = 15_000;

const config = loadConfig();
// The agent's commands inherit the bot's environment; the API's token stays
// out of it. /proc/1/environ still holds it: see ARCHITECTURE.md.
delete process.env.CORE_API_TOKEN;
const log = createLogger(config.logLevel, config.logFormat);

const shutdown = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    log.info({ signal }, "shutting down");
    shutdown.abort();
  });
}

const client = new MatrixClient(config.homeserverUrl, log);
await client.login(config.userId, config.password);

async function resolveRoom(room: string): Promise<string | undefined> {
  try {
    return room.startsWith("#") ? await client.resolveAlias(room) : room;
  } catch (error) {
    log.warn({ room, err: error }, "cannot resolve room address");
    return undefined;
  }
}

const allowedSpaces = new Set<string>();
for (const space of config.allowedSpaces) {
  const spaceId = await resolveRoom(space);
  if (spaceId) {
    allowedSpaces.add(spaceId);
  }
}
const lobbyRoomId = config.lobbyRoom
  ? await resolveRoom(config.lobbyRoom)
  : undefined;
log.info({ spaces: [...allowedSpaces], lobbyRoomId }, "rooms configured");

const state = await BotState.load(config.stateFile, log);

const agent = new PiAgent({
  rules: await loadAgentRules(),
  workspaceDir: config.workspaceDir,
  sessionsDir: config.sessionsDir,
  provider: config.piProvider,
  model: config.piModel,
  log,
});

const bot = new Bot({
  userId: config.userId,
  allowedUsers: config.allowedUsers,
  allowedSpaces,
  lobbyRoomId,
  chat: client,
  agent,
  log,
  state,
  status: { delayMs: config.statusDelayMs },
});

await bot.start();

let api: ApiServer | undefined;
if (config.api) {
  api = new ApiServer({ ...config.api, bot, log });
  await api.listen(config.api.port, config.api.host);
}

// The token is written with the messages the batch queued, so a restart
// neither answers a message twice nor misses one.
let since = state.syncToken;
log.info({ resumed: since !== undefined }, "starting the sync loop");
while (!shutdown.signal.aborted) {
  try {
    const sync = await client.sync(since, SYNC_TIMEOUT_MS, shutdown.signal);
    await bot.handleSync(sync, since === undefined, since);
    since = sync.next_batch;
    state.setSyncToken(since);
    await state.flush();
    await writeFile(config.heartbeatFile, new Date().toISOString());
  } catch (error) {
    if (shutdown.signal.aborted) {
      break;
    }
    log.warn({ err: error, retryInMs: RETRY_DELAY_MS }, "sync failed");
    await sleep(RETRY_DELAY_MS, undefined, { signal: shutdown.signal }).catch(
      () => undefined,
    );
  }
}

await api?.close();
await bot.stop(GRACE_PERIOD_MS);
await agent.dispose();
await state.flush().catch((error: unknown) => {
  log.warn({ err: error }, "cannot write the bot state");
});
await client.logout().catch((error: unknown) => {
  log.warn({ err: error }, "logout failed");
});
log.info("stopped");
log.flush(() => process.exit(0));
