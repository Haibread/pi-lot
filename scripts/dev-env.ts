// Seeds and checks the local development environment: the pi-lab space, its
// rooms and the bot's invite. Run through `task dev` and `task dev:reset`.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";

const SYNAPSE = "http://localhost:8008";
const HOMESERVER = `${SYNAPSE}/_matrix/client/v3`;
const SERVER = "localhost";
const BOT = `@pi:${SERVER}`;
const SPACE = {
  alias: "pi-lab",
  name: "pi lab",
  topic: "Rooms where pi answers",
};
const ROOMS = [
  {
    alias: "pi-lab-general",
    name: "general",
    topic: "Ask pi anything: it opens a channel for bigger topics",
  },
  { alias: "pi-lab-sandbox", name: "sandbox", topic: "Try things out with pi" },
];

type Json = Record<string, unknown>;

if (existsSync(".env")) {
  process.loadEnvFile(".env");
}

async function call<T = Json>(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${HOMESERVER}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => ({}))) as Json;
  if (!response.ok) {
    throw new Error(
      `${method} ${path.split("?")[0]} failed with ${response.status}: ${payload.errcode ?? ""}`,
    );
  }
  return payload as T;
}

const enc = encodeURIComponent;

async function resolve(alias: string): Promise<string | undefined> {
  try {
    const { room_id } = await call<{ room_id: string }>(
      "GET",
      `/directory/room/${enc(`#${alias}:${SERVER}`)}`,
    );
    return room_id;
  } catch {
    return undefined;
  }
}

async function membership(
  token: string,
  roomId: string,
  userId: string,
): Promise<string | undefined> {
  try {
    const { membership } = await call<{ membership: string }>(
      "GET",
      `/rooms/${enc(roomId)}/state/m.room.member/${enc(userId)}`,
      token,
    );
    return membership;
  } catch {
    return undefined;
  }
}

async function login(): Promise<string> {
  const password = process.env.MATRIX_ADMIN_PASSWORD;
  if (!password) {
    throw new Error("MATRIX_ADMIN_PASSWORD is not set: see .env.example");
  }
  const { access_token } = await call<{ access_token: string }>(
    "POST",
    "/login",
    undefined,
    {
      type: "m.login.password",
      identifier: { type: "m.id.user", user: "admin" },
      password,
    },
  );
  return access_token;
}

function warnAboutConfig(): void {
  const lobby = process.env.MATRIX_LOBBY_ROOM ?? "";
  if (lobby.trim() !== `#${ROOMS[0].alias}:${SERVER}`) {
    console.warn(
      `warning: MATRIX_LOBBY_ROOM is not #${ROOMS[0].alias}:${SERVER}; the bot will not triage requests there`,
    );
  }
  const spaces = (process.env.MATRIX_ALLOWED_SPACES ?? "").split(",");
  if (
    !spaces.map((space) => space.trim()).includes(`#${SPACE.alias}:${SERVER}`)
  ) {
    console.warn(
      `warning: MATRIX_ALLOWED_SPACES does not list #${SPACE.alias}:${SERVER}; the bot will ignore the space`,
    );
  }
  const users = (process.env.MATRIX_ALLOWED_USERS ?? "").split(",");
  if (!users.map((user) => user.trim()).includes(`@admin:${SERVER}`)) {
    console.warn(
      `warning: MATRIX_ALLOWED_USERS does not list @admin:${SERVER}; the bot will not answer you`,
    );
  }
}

async function seed(): Promise<void> {
  warnAboutConfig();
  const token = await login();

  let spaceId = await resolve(SPACE.alias);
  if (spaceId) {
    console.log(`space #${SPACE.alias}:${SERVER} exists`);
  } else {
    ({ room_id: spaceId } = await call<{ room_id: string }>(
      "POST",
      "/createRoom",
      token,
      {
        name: SPACE.name,
        topic: SPACE.topic,
        room_alias_name: SPACE.alias,
        preset: "private_chat",
        creation_content: { type: "m.space" },
      },
    ));
    console.log(`created space #${SPACE.alias}:${SERVER}`);
  }

  for (const room of ROOMS) {
    let roomId = await resolve(room.alias);
    if (roomId) {
      console.log(`room #${room.alias}:${SERVER} exists`);
    } else {
      ({ room_id: roomId } = await call<{ room_id: string }>(
        "POST",
        "/createRoom",
        token,
        {
          name: room.name,
          topic: room.topic,
          room_alias_name: room.alias,
          preset: "private_chat",
          initial_state: [
            {
              type: "m.room.join_rules",
              state_key: "",
              content: {
                join_rule: "restricted",
                allow: [{ type: "m.room_membership", room_id: spaceId }],
              },
            },
            {
              type: "m.space.parent",
              state_key: spaceId,
              content: { via: [SERVER], canonical: true },
            },
          ],
        },
      ));
      console.log(`created room #${room.alias}:${SERVER}`);
    }
    await call(
      "PUT",
      `/rooms/${enc(spaceId)}/state/m.space.child/${enc(roomId)}`,
      token,
      { via: [SERVER] },
    );
  }

  // A burst of answers across rooms would otherwise hit Synapse's per-user
  // message rate limit.
  const override = await fetch(
    `${SYNAPSE}/_synapse/admin/v1/users/${enc(BOT)}/override_ratelimit`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ messages_per_second: 0, burst_count: 0 }),
    },
  );
  if (!override.ok) {
    throw new Error(
      `lifting ${BOT}'s rate limit failed with ${override.status}`,
    );
  }
  console.log(`lifted ${BOT}'s message rate limit`);

  // The bot adds the channels it creates to the space, which takes a moderator.
  const powerLevels = await call<{ users?: Record<string, number> }>(
    "GET",
    `/rooms/${enc(spaceId)}/state/m.room.power_levels/`,
    token,
  );
  if ((powerLevels.users?.[BOT] ?? 0) < 50) {
    await call(
      "PUT",
      `/rooms/${enc(spaceId)}/state/m.room.power_levels/`,
      token,
      { ...powerLevels, users: { ...powerLevels.users, [BOT]: 50 } },
    );
    console.log(`made ${BOT} a moderator of the space`);
  }

  const botMembership = await membership(token, spaceId, BOT);
  if (botMembership === "join" || botMembership === "invite") {
    console.log(
      `${BOT} is already ${botMembership === "join" ? "in" : "invited to"} the space`,
    );
  } else {
    await call("POST", `/rooms/${enc(spaceId)}/invite`, token, {
      user_id: BOT,
    });
    console.log(`invited ${BOT} to the space`);
  }

  await call("POST", "/logout", token, {});
}

async function wait(): Promise<void> {
  const token = await login();
  const targets = [SPACE, ...ROOMS];
  const deadline = Date.now() + 60_000;
  const missing = new Set(targets.map((target) => target.alias));
  while (missing.size > 0 && Date.now() < deadline) {
    for (const alias of [...missing]) {
      const roomId = await resolve(alias);
      if (roomId && (await membership(token, roomId, BOT)) === "join") {
        missing.delete(alias);
        console.log(`${BOT} joined #${alias}:${SERVER}`);
      }
    }
    if (missing.size > 0) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  await call("POST", "/logout", token, {});
  if (missing.size > 0) {
    throw new Error(
      `${BOT} did not join ${[...missing].map((alias) => `#${alias}:${SERVER}`).join(", ")}: see task logs`,
    );
  }
  console.log(
    `ready: open http://localhost:8080, sign in as admin, and talk to pi in the "${SPACE.name}" space`,
  );
}

async function reset(): Promise<void> {
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const answer = await prompt.question(
    "This deletes every account, room, message and the agent's workspace. Type 'reset' to confirm: ",
  );
  prompt.close();
  if (answer.trim() !== "reset") {
    console.log("aborted");
    return;
  }
  execFileSync("docker", ["compose", "down", "--volumes"], {
    stdio: "inherit",
  });
  console.log("done: run task dev to rebuild the environment");
}

const commands: Record<string, () => Promise<void>> = { seed, wait, reset };
const command = commands[process.argv[2] ?? ""];
if (!command) {
  console.error(
    `usage: node scripts/dev-env.ts ${Object.keys(commands).join("|")}`,
  );
  process.exit(2);
}
try {
  await command();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
