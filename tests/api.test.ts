import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiServer } from "../src/api.ts";
import {
  API_MESSAGE_PREFIX,
  API_SENDER_FIELD,
  Bot,
  POLL_START,
} from "../src/bot.ts";
import type { MatrixEvent } from "../src/matrix.ts";
import type { Agent } from "../src/runner.ts";
import { BotState } from "../src/state.ts";
import { fakeAgent, fakeChat } from "./fakes.ts";

const BOT = "@pi:localhost";
const OWNER = "@alice:localhost";
const ROOM = "!room:localhost";
const LOBBY = "!lobby:localhost";
const SPACE = "!space:localhost";
const TOKEN = "s3cret-t0ken";

const servers: ApiServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

// A run that asks a question when prompted with "deploy".
const asking: Agent["reply"] = async (_room, prompt, { room }) => {
  if (prompt.text !== "deploy") {
    return `echo: ${prompt.text}`;
  }
  return `deploying to ${await room.askUser("Where?", ["staging", "prod"])}`;
};

async function setup({
  reply,
  lobby = true,
}: {
  reply?: Agent["reply"];
  lobby?: boolean;
} = {}) {
  const chat = fakeChat();
  chat.getJoinedRooms.mockResolvedValue([ROOM, LOBBY, SPACE]);
  chat.getRoomState.mockImplementation(async (roomId) => {
    if (roomId === SPACE) {
      return [
        { type: "m.room.create", sender: BOT, content: { type: "m.space" } },
      ];
    }
    return [
      {
        type: "m.room.name",
        sender: OWNER,
        state_key: "",
        content: { name: roomId === LOBBY ? "general" : "deploys" },
      },
    ];
  });
  const state = BotState.inMemory();
  const bot = new Bot({
    userId: BOT,
    allowedUsers: new Set([OWNER]),
    lobbyRoomId: lobby ? LOBBY : undefined,
    chat,
    agent: fakeAgent(reply),
    log: pino({ level: "silent" }),
    state,
  });
  const server = new ApiServer({
    token: TOKEN,
    owner: OWNER,
    bot,
    log: pino({ level: "silent" }),
  });
  servers.push(server);
  const { port } = await server.listen(0, "127.0.0.1");
  const call = (method: string, path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { bot, chat, state, port, call };
}

const room = encodeURIComponent(ROOM);

function text(sender: string, body: string): MatrixEvent {
  return {
    type: "m.room.message",
    sender,
    content: { msgtype: "m.text", body },
  };
}

describe("API authentication", () => {
  it("refuses a request without the right bearer token", async () => {
    const { port } = await setup();
    const url = `http://127.0.0.1:${port}/v1/conversations`;
    const attempts: Record<string, string>[] = [
      {},
      { authorization: "Bearer wrong" },
      { authorization: `Basic ${TOKEN}` },
      { authorization: `Bearer ${TOKEN}x` },
    ];
    for (const headers of attempts) {
      const response = await fetch(url, { headers });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
      expect(response.headers.get("content-type")).toBe(
        "application/problem+json",
      );
    }
  });

  it("answers unknown routes and methods with 404 and 405", async () => {
    const { call } = await setup();
    expect((await call("GET", "/v1/nothing")).status).toBe(404);
    expect((await call("GET", "/conversations")).status).toBe(404);
    const response = await call("DELETE", "/v1/conversations");
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, POST");
  });
});

describe("API conversations", () => {
  it("lists the rooms the bot is in, spaces aside, one page at a time", async () => {
    const { call } = await setup();
    const response = await call("GET", "/v1/conversations");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      items: [
        {
          id: ROOM,
          name: "deploys",
          topic: null,
          kind: "channel",
          state: "idle",
          question: null,
          queueLength: 0,
          lastReply: null,
        },
        expect.objectContaining({ id: LOBBY, name: "general", kind: "lobby" }),
      ],
      page: 1,
      perPage: 50,
      total: 2,
    });
    const second = await call("GET", "/v1/conversations?page=2&perPage=1");
    expect(await second.json()).toMatchObject({
      items: [{ id: LOBBY }],
      page: 2,
      perPage: 1,
      total: 2,
    });
    expect((await call("GET", "/v1/conversations?perPage=500")).status).toBe(
      400,
    );
  });

  it("reads one conversation, and 404 for a room the bot is not in", async () => {
    const { call } = await setup();
    const response = await call("GET", `/v1/conversations/${room}`);
    expect(await response.json()).toMatchObject({ id: ROOM, kind: "channel" });
    expect(
      (await call("GET", `/v1/conversations/${encodeURIComponent("!x:y")}`))
        .status,
    ).toBe(404);
    expect(
      (await call("GET", `/v1/conversations/${encodeURIComponent(SPACE)}`))
        .status,
    ).toBe(404);
  });

  it("creates a channel in the lobby's space, for the owner, and starts it on the brief", async () => {
    const { bot, chat, call } = await setup();
    chat.createRoom.mockResolvedValue("!new:localhost");
    const response = await call("POST", "/v1/conversations", {
      name: "postgres",
      topic: "Migrate to Postgres",
      brief: "Move the app to Postgres 18",
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("location")).toBe(
      `/v1/conversations/${encodeURIComponent("!new:localhost")}`,
    );
    expect(await response.json()).toMatchObject({
      id: "!new:localhost",
      name: "postgres",
      kind: "channel",
    });
    expect(chat.createRoom).toHaveBeenCalledWith(
      expect.objectContaining({ name: "postgres", invite: [OWNER] }),
    );
    await bot.drain();
    expect(
      chat.sendText.mock.calls.map(([roomId, body]) => [roomId, body]),
    ).toEqual([
      [
        "!new:localhost",
        expect.stringContaining("Move the app to Postgres 18"),
      ],
      ["!new:localhost", "echo: Move the app to Postgres 18"],
    ]);
  });

  it("refuses an incomplete channel, and one without a lobby", async () => {
    const { call } = await setup();
    const missing = await call("POST", "/v1/conversations", { name: "x" });
    expect(missing.status).toBe(422);
    expect((await missing.json()).detail).toBe(
      "topic must be a non-empty string",
    );
    const broken = await fetch(missing.url, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: "{",
    });
    expect(broken.status).toBe(400);

    const noLobby = await setup({ lobby: false });
    const response = await noLobby.call("POST", "/v1/conversations", {
      name: "x",
      topic: "y",
      brief: "z",
    });
    expect(response.status).toBe(503);
    expect((await response.json()).detail).toContain("MATRIX_LOBBY_ROOM");
  });
});

describe("API messages", () => {
  it("posts the message in the room, then queues it as the owner's prompt", async () => {
    const { bot, chat, state, call } = await setup();
    chat.sendEvent.mockResolvedValueOnce("$api");
    const response = await call("POST", `/v1/conversations/${room}/messages`, {
      text: "status of the deploy?",
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      queued: true,
      runInProgress: false,
      position: 0,
    });
    expect(chat.sendEvent).toHaveBeenCalledWith(
      ROOM,
      "m.room.message",
      expect.objectContaining({
        body: `${API_MESSAGE_PREFIX}status of the deploy?`,
        [API_SENDER_FIELD]: OWNER,
      }),
    );
    await bot.drain();
    expect(chat.sendText).toHaveBeenLastCalledWith(
      ROOM,
      "echo: status of the deploy?",
      expect.any(String),
    );
    expect(state.pending()).toEqual([]);
    const listed = await call("GET", `/v1/conversations/${room}`);
    expect((await listed.json()).lastReply).toEqual({
      excerpt: "echo: status of the deploy?",
      at: expect.any(String),
    });
  });

  it("never takes a message as the answer to a waiting question", async () => {
    const { bot, chat, call } = await setup({ reply: asking });
    chat.sendEvent.mockImplementation(async (_room, type) =>
      type === POLL_START ? "$poll" : "$api",
    );
    await bot.handleSync(
      {
        next_batch: "s1",
        rooms: {
          join: { [ROOM]: { timeline: { events: [text(OWNER, "deploy")] } } },
        },
      },
      false,
    );
    await vi.waitFor(async () => {
      const conversation = await (
        await call("GET", `/v1/conversations/${room}`)
      ).json();
      expect(conversation.state).toBe("waiting_question");
    });

    const response = await call("POST", `/v1/conversations/${room}/messages`, {
      text: "staging",
    });
    expect(await response.json()).toEqual({
      queued: true,
      runInProgress: true,
      position: 0,
    });
    const conversation = await (
      await call("GET", `/v1/conversations/${room}`)
    ).json();
    expect(conversation).toMatchObject({
      state: "waiting_question",
      queueLength: 1,
      question: { text: "Where?", options: ["staging", "prod"] },
    });

    const questionId = conversation.question.id;
    const answer = await call("POST", `/v1/questions/${questionId}/answers`, {
      text: "prod",
    });
    expect(answer.status).toBe(204);
    await bot.drain();
    expect(chat.sendText.mock.calls.map(([, body]) => body)).toEqual([
      "deploying to prod",
      "echo: staging",
    ]);
  });

  it("replays a message still queued when the bot stopped, as the owner's", async () => {
    const { bot, chat, state, call } = await setup({
      reply: (_room, prompt, { signal }) =>
        prompt.text === "slow"
          ? new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () =>
                reject(new Error("the run was aborted")),
              );
            })
          : Promise.resolve(`echo: ${prompt.text}`),
    });
    chat.sendEvent.mockResolvedValueOnce("$slow").mockResolvedValueOnce("$api");
    await call("POST", `/v1/conversations/${room}/messages`, { text: "slow" });
    const queued = await call("POST", `/v1/conversations/${room}/messages`, {
      text: "next",
    });
    expect(await queued.json()).toMatchObject({ runInProgress: true });
    await bot.stop(10);
    expect(state.pending()).toEqual([[ROOM, ["$api"]]]);

    const restarted = fakeChat();
    restarted.getEvent.mockResolvedValue({
      type: "m.room.message",
      sender: BOT,
      content: {
        msgtype: "m.text",
        body: `${API_MESSAGE_PREFIX}next`,
        [API_SENDER_FIELD]: OWNER,
      },
    });
    const prompts: string[] = [];
    const second = new Bot({
      userId: BOT,
      allowedUsers: new Set([OWNER]),
      chat: restarted,
      agent: fakeAgent(async (_room, prompt) => {
        prompts.push(`${prompt.sender}: ${prompt.text}`);
        return "ok";
      }),
      log: pino({ level: "silent" }),
      state,
    });
    await second.start();
    await second.drain();
    expect(prompts).toEqual([`${OWNER}: next`]);
    expect(state.pending()).toEqual([]);
  });

  it("404 for a message to a room the bot is not in", async () => {
    const { chat, call } = await setup();
    const response = await call(
      "POST",
      `/v1/conversations/${encodeURIComponent("!x:y")}/messages`,
      { text: "hi" },
    );
    expect(response.status).toBe(404);
    expect(chat.sendEvent).not.toHaveBeenCalled();
  });
});

describe("API questions", () => {
  it("takes the first answer, 409 for a later one, 404 for an unknown question", async () => {
    const { bot, chat, call } = await setup({ reply: asking });
    chat.sendEvent.mockResolvedValue("$poll");
    await bot.handleSync(
      {
        next_batch: "s1",
        rooms: {
          join: { [ROOM]: { timeline: { events: [text(OWNER, "deploy")] } } },
        },
      },
      false,
    );
    await vi.waitFor(() =>
      expect(bot.runner.waitingQuestion(ROOM)).toBeDefined(),
    );
    const id = bot.runner.waitingQuestion(ROOM)?.questionId ?? "";

    const first = await call("POST", `/v1/questions/${id}/answers`, {
      text: "staging",
    });
    expect(first.status).toBe(204);
    const second = await call("POST", `/v1/questions/${id}/answers`, {
      text: "prod",
    });
    expect(second.status).toBe(409);
    const unknown = await call("POST", "/v1/questions/nope/answers", {
      text: "prod",
    });
    expect(unknown.status).toBe(404);
    await bot.drain();
    expect(chat.sendText).toHaveBeenLastCalledWith(
      ROOM,
      "deploying to staging",
      expect.any(String),
    );
  });
});

describe("API events", () => {
  it("streams the runner's events, without tool arguments", async () => {
    const { bot, port, call } = await setup({
      reply: async (_room, prompt, { onProgress }) => {
        onProgress?.({
          type: "tool_start",
          id: "1",
          tool: "bash",
          args: { command: "curl -H 'Authorization: Bearer x'" },
        });
        return `echo: ${prompt.text}`;
      },
    });
    const stream = await fetch(`http://127.0.0.1:${port}/v1/events`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    const reader = stream.body?.getReader();
    const decoder = new TextDecoder();
    let received = "";
    await call("POST", `/v1/conversations/${room}/messages`, { text: "hi" });
    await bot.drain();
    while (!received.includes("event: run_finished")) {
      const chunk = await reader?.read();
      if (!chunk || chunk.done) {
        break;
      }
      received += decoder.decode(chunk.value);
    }
    await reader?.cancel();
    const events = [...received.matchAll(/^event: (\w+)$/gm)].map(
      ([, type]) => type,
    );
    expect(events).toEqual(["run_started", "run_progress", "run_finished"]);
    expect(received).toContain('"tool":"bash"');
    expect(received).not.toContain("Authorization");
    expect(received).toContain('"reply":"echo: hi"');
  });
});
