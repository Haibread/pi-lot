import { pino } from "pino";
import { describe, expect, it, vi } from "vitest";
import {
  Bot,
  ENCRYPTED_ROOM_NOTICE,
  IMAGE_DOWNLOAD_FAILED_NOTICE,
  IMAGE_TOO_LARGE_NOTICE,
  INTERRUPTED_NOTICE,
  MAX_IMAGE_BYTES,
  NEW_SESSION_ABANDON,
  NEW_SESSION_NOTICE,
  POLL_END,
  POLL_RESPONSE,
  POLL_START,
  RESTART_OUTCOME,
  resolveAnswer,
  stripReplyFallback,
  UNSUPPORTED_IMAGE_NOTICE,
} from "../src/bot.ts";
import {
  type MatrixEvent,
  MediaTooLargeError,
  type SyncResponse,
} from "../src/matrix.ts";
import type { Agent, Prompt, RoomContext } from "../src/runner.ts";
import { BotState } from "../src/state.ts";
import type { StatusOptions } from "../src/status.ts";
import { fakeChat } from "./fakes.ts";

const BOT = "@pi:localhost";
const ALICE = "@alice:localhost";
const BOB = "@bob:localhost";
const MALLORY = "@mallory:localhost";
const ROOM = "!room:localhost";

function setup(
  agent: Pick<Agent, "reply"> & Partial<Agent> = {
    reply: async (_room, prompt) => `echo: ${prompt.text}`,
  },
  status: Partial<StatusOptions> = {},
  state = BotState.inMemory(),
) {
  const chat = fakeChat();
  const reset = vi.fn<Agent["reset"]>(async () => {});
  const bot = new Bot({
    userId: BOT,
    allowedUsers: new Set([ALICE, BOB]),
    chat,
    agent: { reset, ...agent },
    log: pino({ level: "silent" }),
    state,
    status,
  });
  return { bot, chat, reset, state };
}

function text(sender: string, body: string, extra = {}): MatrixEvent {
  return {
    type: "m.room.message",
    sender,
    content: { msgtype: "m.text", body, ...extra },
  };
}

function timeline(...events: MatrixEvent[]): SyncResponse {
  return {
    next_batch: "s1",
    rooms: { join: { [ROOM]: { timeline: { events } } } },
  };
}

function invite(sender: string): SyncResponse {
  return {
    next_batch: "s1",
    rooms: {
      invite: {
        [ROOM]: {
          invite_state: {
            events: [
              {
                type: "m.room.member",
                sender,
                state_key: BOT,
                content: { membership: "invite" },
              },
            ],
          },
        },
      },
    },
  };
}

describe("Bot", () => {
  it("answers an allowed user's message in the room", async () => {
    const { bot, chat } = setup();
    bot.handleSync(timeline(text(ALICE, "hello")), false);
    await bot.drain();
    expect(chat.sendText).toHaveBeenCalledWith(
      ROOM,
      "echo: hello",
      "<p>echo: hello</p>",
    );
    expect(chat.setTyping).toHaveBeenNthCalledWith(1, ROOM, true);
    expect(chat.setTyping).toHaveBeenLastCalledWith(ROOM, false);
  });

  it("ignores its own messages and users outside the allowlist", async () => {
    const { bot, chat } = setup();
    bot.handleSync(timeline(text(BOT, "mine"), text(MALLORY, "hi")), false);
    await bot.drain();
    expect(chat.sendText).not.toHaveBeenCalled();
  });

  it("ignores edits and non-text messages", async () => {
    const { bot, chat } = setup();
    bot.handleSync(
      timeline(
        text(ALICE, "* fixed", { "m.relates_to": { rel_type: "m.replace" } }),
        {
          type: "m.room.message",
          sender: ALICE,
          content: { msgtype: "m.image", body: "a.png" },
        },
        { type: "m.reaction", sender: ALICE, content: {} },
      ),
      false,
    );
    await bot.drain();
    expect(chat.sendText).not.toHaveBeenCalled();
  });

  it("skips the timeline of the initial sync", async () => {
    const { bot, chat } = setup();
    bot.handleSync(timeline(text(ALICE, "old message")), true);
    await bot.drain();
    expect(chat.sendText).not.toHaveBeenCalled();
  });

  it("joins rooms only when invited by an allowed user", async () => {
    const { bot, chat } = setup();
    bot.handleSync(invite(MALLORY), true);
    await bot.drain();
    expect(chat.joinRoom).not.toHaveBeenCalled();

    bot.handleSync(invite(ALICE), true);
    await bot.drain();
    expect(chat.joinRoom).toHaveBeenCalledWith(ROOM);
  });

  it("does not join a space outside the allowlist, even from an allowed user", async () => {
    const { bot, chat } = setup();
    const sync = invite(ALICE);
    sync.rooms?.invite?.[ROOM].invite_state?.events?.push({
      type: "m.room.create",
      sender: ALICE,
      state_key: "",
      content: { type: "m.space" },
    });
    bot.handleSync(sync, true);
    await bot.drain();
    expect(chat.joinRoom).not.toHaveBeenCalled();
  });

  it("warns once per room about encrypted messages", async () => {
    const { bot, chat } = setup();
    const encrypted = { type: "m.room.encrypted", sender: ALICE, content: {} };
    bot.handleSync(timeline(encrypted, encrypted), false);
    await bot.drain();
    expect(chat.sendText).toHaveBeenCalledTimes(1);
    expect(chat.sendText).toHaveBeenCalledWith(ROOM, ENCRYPTED_ROOM_NOTICE);
  });

  it("answers messages of a room one at a time, in order", async () => {
    const order: string[] = [];
    const { bot, chat } = setup({
      reply: async (_room, { text: body }) => {
        order.push(`start ${body}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(`end ${body}`);
        return body;
      },
    });
    bot.handleSync(timeline(text(ALICE, "1"), text(ALICE, "2")), false);
    await bot.drain();
    expect(order).toEqual(["start 1", "end 1", "start 2", "end 2"]);
    expect(chat.sendText.mock.calls.map(([, body]) => body)).toEqual([
      "1",
      "2",
    ]);
  });

  it("posts a run's answer before the room's next run starts", async () => {
    const order: string[] = [];
    const { bot, chat } = setup({
      reply: async (_room, { text: body }) => {
        order.push(`run ${body}`);
        return body;
      },
    });
    chat.sendText.mockImplementation(async (_room, body) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push(`posted ${body}`);
      return "$event";
    });
    bot.handleSync(timeline(text(ALICE, "1"), text(ALICE, "2")), false);
    await bot.drain();
    expect(order).toEqual(["run 1", "posted 1", "run 2", "posted 2"]);
  });

  it("reports an agent failure in the room", async () => {
    const { bot, chat } = setup({
      reply: async () => {
        throw new Error("quota exceeded");
      },
    });
    bot.handleSync(timeline(text(ALICE, "hello")), false);
    await bot.drain();
    expect(chat.sendText).toHaveBeenCalledWith(
      ROOM,
      "The agent failed: quota exceeded",
    );
    expect(chat.setTyping).toHaveBeenLastCalledWith(ROOM, false);
  });
  it("posts a status message before the answer of a slow run that uses tools", async () => {
    const { bot, chat } = setup(
      {
        reply: async (_room, { text: body }, { onProgress }) => {
          onProgress?.({
            type: "tool_start",
            id: "1",
            tool: "bash",
            args: { command: "npm test" },
          });
          onProgress?.({ type: "tool_end", id: "1", isError: false });
          await new Promise((resolve) => setTimeout(resolve, 60));
          return body;
        },
      },
      { delayMs: 20, updateIntervalMs: 5 },
    );
    bot.handleSync(timeline(text(ALICE, "run the tests")), false);
    await bot.drain();
    const sent = chat.sendText.mock.calls.map(([, body]) => body);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatch(/^⏳ Working · 1 step/);
    expect(sent[1]).toBe("run the tests");
    expect(chat.editText.mock.lastCall?.[2]).toMatch(/^✅ Done · 1 step/);
  });

  it("answers directly when the run is fast, even with tools", async () => {
    const { bot, chat } = setup(
      {
        reply: async (_room, { text: body }, { onProgress }) => {
          onProgress?.({
            type: "tool_start",
            id: "1",
            tool: "read",
            args: { path: "a.ts" },
          });
          return body;
        },
      },
      { delayMs: 50 },
    );
    bot.handleSync(timeline(text(ALICE, "quick")), false);
    await bot.drain();
    expect(chat.sendText.mock.calls.map(([, body]) => body)).toEqual(["quick"]);
    expect(chat.editText).not.toHaveBeenCalled();
  });
});

describe("Bot images", () => {
  function image(content: Record<string, unknown> = {}): MatrixEvent {
    return {
      type: "m.room.message",
      sender: ALICE,
      content: {
        msgtype: "m.image",
        body: "shot.png",
        url: "mxc://localhost/abc",
        info: { mimetype: "image/png" },
        ...content,
      },
    };
  }

  function recordingAgent() {
    const prompts: Prompt[] = [];
    const agent: Pick<Agent, "reply"> = {
      reply: async (_room, prompt) => {
        prompts.push(prompt);
        return "ok";
      },
    };
    return { agent, prompts };
  }

  it("holds an image without caption until the next text message", async () => {
    const { agent, prompts } = recordingAgent();
    const { bot, chat } = setup(agent);
    bot.handleSync(timeline(image()), false);
    await bot.drain();
    expect(prompts).toEqual([]);
    expect(chat.sendText).not.toHaveBeenCalled();

    bot.handleSync(timeline(text(ALICE, "what is this?")), false);
    await bot.drain();
    expect(prompts).toEqual([
      {
        text: "what is this?",
        images: [{ data: "AQID", mimeType: "image/png" }],
        sender: ALICE,
      },
    ]);
    expect(chat.downloadMedia).toHaveBeenCalledWith(
      "mxc://localhost/abc",
      MAX_IMAGE_BYTES,
    );

    bot.handleSync(timeline(text(ALICE, "and now?")), false);
    await bot.drain();
    expect(prompts[1]).toEqual({ text: "and now?", images: [], sender: ALICE });
  });

  it("answers an image with a caption right away", async () => {
    const { agent, prompts } = recordingAgent();
    const { bot } = setup(agent);
    bot.handleSync(
      timeline(image({ body: "fix this error", filename: "shot.png" })),
      false,
    );
    await bot.drain();
    expect(prompts).toEqual([
      {
        text: "fix this error",
        images: [{ data: "AQID", mimeType: "image/png" }],
        sender: ALICE,
      },
    ]);
  });

  it("refuses an image type the model cannot read", async () => {
    const { bot, chat } = setup();
    bot.handleSync(
      timeline(image({ info: { mimetype: "image/svg+xml" } })),
      false,
    );
    await bot.drain();
    expect(chat.downloadMedia).not.toHaveBeenCalled();
    expect(chat.sendText).toHaveBeenCalledWith(ROOM, UNSUPPORTED_IMAGE_NOTICE);
  });

  it("refuses an image over the size limit", async () => {
    const { bot, chat } = setup();
    chat.downloadMedia.mockRejectedValueOnce(
      new MediaTooLargeError(MAX_IMAGE_BYTES),
    );
    bot.handleSync(timeline(image()), false);
    await bot.drain();
    expect(chat.sendText).toHaveBeenCalledWith(ROOM, IMAGE_TOO_LARGE_NOTICE);
  });

  it("says so when the image cannot be downloaded", async () => {
    const { bot, chat } = setup();
    chat.downloadMedia.mockRejectedValueOnce(new Error("404"));
    bot.handleSync(timeline(image()), false);
    await bot.drain();
    expect(chat.sendText).toHaveBeenCalledWith(
      ROOM,
      IMAGE_DOWNLOAD_FAILED_NOTICE,
    );
  });
});

describe("Bot lobby", () => {
  const LOBBY = ROOM;

  function contextAgent() {
    const contexts: RoomContext[] = [];
    const prompts: Prompt[] = [];
    const agent: Pick<Agent, "reply"> = {
      reply: async (_room, prompt, { room }) => {
        contexts.push(room);
        prompts.push(prompt);
        return "ok";
      },
    };
    return { agent, contexts, prompts };
  }

  function lobbyBot(agent: Pick<Agent, "reply">) {
    const chat = fakeChat();
    const bot = new Bot({
      userId: BOT,
      allowedUsers: new Set([ALICE]),
      lobbyRoomId: LOBBY,
      chat,
      agent: { reset: async () => {}, ...agent },
      log: pino({ level: "silent" }),
    });
    return { bot, chat };
  }

  it("offers channel creation in the lobby only", async () => {
    const { agent, contexts } = contextAgent();
    const { bot, chat } = lobbyBot(agent);
    chat.getRoomState.mockResolvedValue([
      {
        type: "m.room.topic",
        sender: ALICE,
        state_key: "",
        content: { topic: "Front desk" },
      },
    ]);
    bot.handleSync(timeline(text(ALICE, "hi")), false);
    bot.handleSync(
      {
        next_batch: "s2",
        rooms: {
          join: {
            "!other:localhost": { timeline: { events: [text(ALICE, "hi")] } },
          },
        },
      },
      false,
    );
    await bot.drain();
    const lobby = contexts.find((context) => context.lobby);
    const other = contexts.find((context) => !context.lobby);
    expect(lobby?.topic).toBe("Front desk");
    expect(lobby?.createChannel).toBeTypeOf("function");
    expect(other?.createChannel).toBeUndefined();
  });

  it("reads a topic only when an allowed user or the bot set it", async () => {
    const { agent, contexts } = contextAgent();
    const { bot, chat } = lobbyBot(agent);
    const topic = (sender: string): MatrixEvent[] => [
      {
        type: "m.room.topic",
        sender,
        state_key: "",
        content: { topic: `set by ${sender}` },
      },
    ];
    for (const sender of [MALLORY, BOT, ALICE]) {
      chat.getRoomState.mockResolvedValueOnce(topic(sender));
      bot.handleSync(timeline(text(ALICE, "hi")), false);
      await bot.drain();
    }
    expect(contexts.map((context) => context.topic)).toEqual([
      undefined,
      `set by ${BOT}`,
      `set by ${ALICE}`,
    ]);
  });

  it("hands a new channel its brief and starts the agent on it", async () => {
    let created: Promise<unknown> | undefined;
    const prompts: Prompt[] = [];
    const agent: Pick<Agent, "reply"> = {
      reply: async (roomId, prompt, { room }) => {
        prompts.push(prompt);
        if (roomId === LOBBY) {
          created = room.createChannel?.({
            name: "postgres",
            topic: "Migrate",
            brief: "Move the app to Postgres 18",
          });
          await created;
        }
        return "ok";
      },
    };
    const { bot, chat } = lobbyBot(agent);
    bot.handleSync(timeline(text(ALICE, "let's migrate to postgres")), false);
    await bot.drain();
    await created;
    await bot.drain();

    expect(chat.createRoom).toHaveBeenCalledTimes(1);
    const introCall = chat.sendText.mock.calls.find(
      ([roomId]) => roomId === "!new:localhost",
    );
    expect(introCall?.[1]).toContain("Move the app to Postgres 18");
    expect(prompts.at(-1)).toEqual({
      text: "Move the app to Postgres 18",
      images: [],
      sender: ALICE,
    });
  });
});

function vote(sender: string, pollId: string, answer: string): MatrixEvent {
  return {
    type: POLL_RESPONSE,
    sender,
    content: {
      "m.relates_to": { rel_type: "m.reference", event_id: pollId },
      [POLL_RESPONSE]: { answers: [answer] },
    },
  };
}

// A run that asks one question when prompted with "deploy" and records the
// answer it gets.
function askingAgent(options?: string[]) {
  const answers: string[] = [];
  const agent: Pick<Agent, "reply"> = {
    reply: async (_room, prompt, { room }) => {
      if (prompt.text !== "deploy") {
        return `echo: ${prompt.text}`;
      }
      answers.push(await room.askUser("Which environment?", options));
      return "done";
    },
  };
  return { agent, answers };
}

const ENVIRONMENTS = ["staging", "production"];

describe("Bot questions", () => {
  it("asks a question with options as a poll and takes a vote", async () => {
    const { agent, answers } = askingAgent(ENVIRONMENTS);
    const { bot, chat } = setup(agent);
    chat.sendEvent.mockResolvedValueOnce("$poll");
    bot.handleSync(timeline(text(ALICE, "deploy")), false);
    await vi.waitFor(() => expect(chat.sendEvent).toHaveBeenCalled());

    const [, type, content] = chat.sendEvent.mock.calls[0];
    expect(type).toBe(POLL_START);
    expect(content).toMatchObject({
      "org.matrix.msc1767.text":
        "❓ Which environment?\n\n1. staging\n2. production",
      [POLL_START]: {
        max_selections: 1,
        question: { "org.matrix.msc1767.text": "Which environment?" },
        answers: [
          { id: "1", "org.matrix.msc1767.text": "staging" },
          { id: "2", "org.matrix.msc1767.text": "production" },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(chat.setTyping).toHaveBeenLastCalledWith(ROOM, false),
    );

    bot.handleSync(timeline(vote(ALICE, "$poll", "2")), false);
    await bot.drain();
    expect(answers).toEqual(["production"]);
    expect(chat.sendEvent).toHaveBeenLastCalledWith(ROOM, POLL_END, {
      "m.relates_to": { rel_type: "m.reference", event_id: "$poll" },
      [POLL_END]: {},
      "org.matrix.msc1767.text": "Answer: production",
    });
    expect(chat.sendText.mock.lastCall?.[1]).toBe("done");
  });

  it("takes a typed answer to a poll, by number or in words, and ends it", async () => {
    for (const [typed, expected] of [
      ["1", "staging"],
      ["both, staging first", "both, staging first"],
    ]) {
      const { agent, answers } = askingAgent(ENVIRONMENTS);
      const { bot, chat } = setup(agent);
      chat.sendEvent.mockResolvedValueOnce("$poll");
      bot.handleSync(timeline(text(ALICE, "deploy")), false);
      await vi.waitFor(() => expect(chat.sendEvent).toHaveBeenCalled());

      bot.handleSync(timeline(text(ALICE, typed)), false);
      await bot.drain();
      expect(answers).toEqual([expected]);
      expect(chat.sendEvent.mock.lastCall?.[1]).toBe(POLL_END);
    }
  });

  it("asks an open question as a message and takes the next one", async () => {
    const { agent, answers } = askingAgent();
    const { bot, chat } = setup(agent);
    bot.handleSync(timeline(text(ALICE, "deploy")), false);
    await vi.waitFor(() => expect(chat.sendText).toHaveBeenCalled());
    expect(chat.sendText.mock.calls[0][1]).toBe("❓ Which environment?");
    expect(chat.sendEvent).not.toHaveBeenCalled();

    bot.handleSync(timeline(text(ALICE, "the new one")), false);
    await bot.drain();
    expect(answers).toEqual(["the new one"]);
  });

  it("queues another user's message instead of taking it as the answer", async () => {
    const { agent, answers } = askingAgent(ENVIRONMENTS);
    const { bot, chat } = setup(agent);
    chat.sendEvent.mockResolvedValueOnce("$poll");
    bot.handleSync(timeline(text(ALICE, "deploy")), false);
    await vi.waitFor(() => expect(chat.sendEvent).toHaveBeenCalled());

    bot.handleSync(timeline(text(BOB, "unrelated")), false);
    bot.handleSync(timeline(text(ALICE, "2")), false);
    await bot.drain();
    expect(answers).toEqual(["production"]);
    expect(chat.sendText.mock.calls.map(([, body]) => body)).toEqual([
      "done",
      "echo: unrelated",
    ]);
  });

  it("takes another user's vote or explicit reply as the answer", async () => {
    const replies: MatrixEvent[] = [
      vote(BOB, "$question", "1"),
      text(BOB, "> <@pi:localhost> Which environment?\n\nstaging", {
        "m.relates_to": { "m.in_reply_to": { event_id: "$question" } },
      }),
      text(BOB, "staging", {
        "m.relates_to": {
          rel_type: "m.thread",
          event_id: "$question",
          is_falling_back: true,
          "m.in_reply_to": { event_id: "$question" },
        },
      }),
    ];
    for (const reply of replies) {
      const { agent, answers } = askingAgent(ENVIRONMENTS);
      const { bot, chat } = setup(agent);
      chat.sendEvent.mockResolvedValueOnce("$question");
      bot.handleSync(timeline(text(ALICE, "deploy")), false);
      await vi.waitFor(() => expect(chat.sendEvent).toHaveBeenCalled());

      bot.handleSync(timeline(reply), false);
      await bot.drain();
      expect(answers).toEqual(["staging"]);
    }
  });

  it("ignores a vote in another poll, and a user outside the allowlist", async () => {
    const { agent, answers } = askingAgent(ENVIRONMENTS);
    const { bot, chat } = setup(agent);
    chat.sendEvent.mockResolvedValueOnce("$poll");
    bot.handleSync(timeline(text(ALICE, "deploy")), false);
    await vi.waitFor(() => expect(chat.sendEvent).toHaveBeenCalled());

    bot.handleSync(timeline(vote(ALICE, "$other", "1")), false);
    bot.handleSync(timeline(vote(MALLORY, "$poll", "1")), false);
    bot.handleSync(timeline(vote(ALICE, "$poll", "2")), false);
    await bot.drain();
    expect(answers).toEqual(["production"]);
  });

  it("keeps an answer that arrives before the question is sent", async () => {
    const { agent, answers } = askingAgent(ENVIRONMENTS);
    const { bot, chat } = setup(agent);
    chat.sendEvent.mockImplementationOnce(async () => {
      bot.handleSync(timeline(text(ALICE, "staging")), false);
      return "$poll";
    });
    bot.handleSync(timeline(text(ALICE, "deploy")), false);
    await bot.drain();
    expect(answers).toEqual(["staging"]);
  });

  it("refuses a second question while one is waiting", async () => {
    let second: unknown;
    const { bot, chat } = setup({
      reply: async (_room, _prompt, { room }) => {
        const first = room.askUser("First?");
        second = await room
          .askUser("Second?")
          .catch((error: Error) => error.message);
        return `answer: ${await first}`;
      },
    });
    bot.handleSync(timeline(text(ALICE, "go")), false);
    await vi.waitFor(() => expect(second).toBeDefined());
    expect(second).toBe("another question is already waiting for an answer");

    bot.handleSync(timeline(text(ALICE, "yes")), false);
    await bot.drain();
    expect(chat.sendText.mock.lastCall?.[1]).toBe("answer: yes");
  });

  it("abandons the question when the run is aborted and ends its poll", async () => {
    const controller = new AbortController();
    let outcome: unknown;
    const { bot, chat } = setup({
      reply: async (_room, _prompt, { room }) => {
        const asked = room.askUser("Sure?", ["yes", "no"], controller.signal);
        controller.abort();
        outcome = await asked.catch((error: Error) => error.message);
        return "stopped";
      },
    });
    bot.handleSync(timeline(text(ALICE, "go")), false);
    await bot.drain();
    expect(outcome).toBe("the question was abandoned");
    expect(chat.sendEvent).toHaveBeenLastCalledWith(
      ROOM,
      POLL_END,
      expect.objectContaining({
        "org.matrix.msc1767.text": "The question was abandoned.",
      }),
    );
  });
});

describe("Bot channel briefs across restarts", () => {
  const LOBBY = ROOM;
  const CHANNEL = "!new:localhost";

  function bot(agent: Pick<Agent, "reply">, state: BotState) {
    const chat = fakeChat();
    const instance = new Bot({
      userId: BOT,
      allowedUsers: new Set([ALICE]),
      lobbyRoomId: LOBBY,
      chat,
      agent: { reset: async () => {}, ...agent },
      log: pino({ level: "silent" }),
      state,
    });
    return { bot: instance, chat };
  }

  it("keeps a brief opened during the stop for the next start", async () => {
    const state = BotState.inMemory();
    const { promise: stopping, resolve: stopRequested } =
      Promise.withResolvers<void>();
    const prompts: [string, Prompt][] = [];
    const agent: Pick<Agent, "reply"> = {
      reply: async (roomId, prompt, { room }) => {
        prompts.push([roomId, prompt]);
        if (roomId === LOBBY) {
          await stopping;
          await room.createChannel?.({
            name: "postgres",
            topic: "Migrate",
            brief: "Move the app to Postgres 18",
          });
        }
        return "ok";
      },
    };
    const first = bot(agent, state);
    await first.bot.handleSync(timeline(text(ALICE, "migrate")), false);
    const stopped = first.bot.stop(1_000);
    stopRequested();
    await stopped;
    expect(first.chat.createRoom).toHaveBeenCalledTimes(1);
    expect(
      first.chat.sendText.mock.calls.some(([roomId]) => roomId === CHANNEL),
    ).toBe(false);
    expect(state.briefs()).toEqual([CHANNEL]);

    const second = bot(agent, state);
    await second.bot.start();
    await second.bot.drain();
    expect(second.chat.sendText.mock.calls[0]?.[0]).toBe(CHANNEL);
    expect(second.chat.sendText.mock.calls[0]?.[1]).toContain(
      "Move the app to Postgres 18",
    );
    expect(prompts.at(-1)).toEqual([
      CHANNEL,
      { text: "Move the app to Postgres 18", images: [], sender: ALICE },
    ]);
    expect(state.briefs()).toEqual([]);
  });
});

describe("Bot questions and !new", () => {
  it("abandons the waiting question on !new, then starts the new conversation", async () => {
    let outcome: unknown;
    const reset = vi.fn<Agent["reset"]>(async () => {});
    const { bot, chat } = setup({
      reply: async (_room, prompt, { room }) => {
        if (prompt.text !== "deploy") {
          return `echo: ${prompt.text}`;
        }
        outcome = await room
          .askUser("Which environment?", ENVIRONMENTS)
          .catch((error: Error) => error.message);
        return "stopped";
      },
      reset,
    });
    chat.sendEvent.mockResolvedValueOnce("$poll");
    bot.handleSync(timeline(text(ALICE, "deploy")), false);
    await vi.waitFor(() => expect(chat.sendEvent).toHaveBeenCalled());

    bot.handleSync(timeline(text(ALICE, "!new")), false);
    await bot.drain();
    expect(outcome).toBe(NEW_SESSION_ABANDON);
    expect(reset).toHaveBeenCalledWith(ROOM);
    expect(chat.sendText.mock.calls.map(([, body]) => body)).toEqual([
      "stopped",
      NEW_SESSION_NOTICE,
    ]);
  });
});

describe("Bot across restarts", () => {
  function withId(event: MatrixEvent, eventId: string): MatrixEvent {
    return { ...event, event_id: eventId };
  }

  // Answers "slow" only once the bot aborts it, as pi does on shutdown.
  const abortableAgent: Pick<Agent, "reply"> = {
    reply: (_room, prompt, { signal }) =>
      prompt.text === "slow"
        ? new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () =>
              reject(new Error("the run was aborted")),
            );
          })
        : Promise.resolve(`echo: ${prompt.text}`),
  };

  it("answers a message only once, however often it is synced", async () => {
    const { bot, chat } = setup();
    const message = withId(text(ALICE, "hello"), "$1");
    await bot.handleSync(timeline(message), false);
    await bot.drain();
    await bot.handleSync(timeline(message), false);
    await bot.drain();
    expect(chat.sendText).toHaveBeenCalledTimes(1);
  });

  it("interrupts the run on stop, then answers the queued message after a restart", async () => {
    const state = BotState.inMemory();
    const first = setup(abortableAgent, {}, state);
    const queued = withId(text(ALICE, "next"), "$2");
    await first.bot.handleSync(
      timeline(withId(text(ALICE, "slow"), "$1"), queued),
      false,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    await first.bot.stop(10);
    expect(first.chat.sendText).toHaveBeenCalledTimes(1);
    expect(first.chat.sendText).toHaveBeenCalledWith(ROOM, INTERRUPTED_NOTICE);
    expect(state.pending()).toEqual([[ROOM, ["$2"]]]);
    expect(state.runs()).toEqual([]);

    const second = setup(abortableAgent, {}, state);
    second.chat.getEvent.mockResolvedValue(queued);
    await second.bot.start();
    await second.bot.drain();
    expect(second.chat.getEvent).toHaveBeenCalledWith(ROOM, "$2");
    expect(second.chat.sendText).toHaveBeenCalledWith(
      ROOM,
      "echo: next",
      "<p>echo: next</p>",
    );
    expect(second.chat.sendText).not.toHaveBeenCalledWith(
      ROOM,
      expect.stringContaining("slow"),
      expect.anything(),
    );
    expect(state.pending()).toEqual([]);
  });

  it("reports a run a crash cut short, its status and its poll", async () => {
    const state = BotState.inMemory();
    state.startRun(ROOM);
    state.updateRun(ROOM, {
      statusEventId: "$status",
      statusBody:
        "⏳ Working · 2 steps · 40 s\n✓ read `a.ts`\n▸ bash `npm test`",
      pollEventId: "$poll",
    });
    const { bot, chat } = setup(undefined, {}, state);
    await bot.start();
    expect(chat.editText).toHaveBeenCalledWith(
      ROOM,
      "$status",
      "⏹ Interrupted · 2 steps · 40 s\n✓ read `a.ts`\n✗ bash `npm test`",
      expect.any(String),
    );
    expect(chat.sendEvent).toHaveBeenCalledWith(
      ROOM,
      POLL_END,
      expect.objectContaining({ "org.matrix.msc1767.text": RESTART_OUTCOME }),
    );
    expect(chat.sendText).toHaveBeenCalledWith(ROOM, INTERRUPTED_NOTICE);
    expect(state.runs()).toEqual([]);
  });

  it("drops a pending message it can no longer fetch", async () => {
    const state = BotState.inMemory();
    state.addPending(ROOM, "$gone");
    const { bot, chat } = setup(undefined, {}, state);
    await bot.start();
    await bot.drain();
    expect(chat.sendText).not.toHaveBeenCalled();
    expect(state.pending()).toEqual([]);
  });

  it("marks done a pending message that no longer calls for an answer", async () => {
    const state = BotState.inMemory();
    state.addPending(ROOM, "$redacted");
    state.addPending(ROOM, "$revoked");
    const { bot, chat } = setup(undefined, {}, state);
    chat.getEvent.mockImplementation(async (_room, eventId) =>
      eventId === "$redacted"
        ? { type: "m.room.message", sender: ALICE, content: {} }
        : text(MALLORY, "hello"),
    );
    await bot.start();
    await bot.drain();
    expect(chat.sendText).not.toHaveBeenCalled();
    expect(state.pending()).toEqual([]);
    expect(state.isKnown(ROOM, "$redacted")).toBe(true);
  });

  it("fetches the events a truncated timeline left out, oldest first", async () => {
    const { bot, chat } = setup();
    chat.getEventsBetween.mockResolvedValue([
      withId(text(ALICE, "missed"), "$1"),
    ]);
    const sync = timeline(withId(text(ALICE, "latest"), "$2"));
    const room = sync.rooms?.join?.[ROOM];
    if (room?.timeline) {
      room.timeline.limited = true;
      room.timeline.prev_batch = "p1";
    }
    await bot.handleSync(sync, false, "s0");
    await bot.drain();
    expect(chat.getEventsBetween).toHaveBeenCalledWith(ROOM, "p1", "s0");
    expect(chat.sendText.mock.calls.map(([, body]) => body)).toEqual([
      "echo: missed",
      "echo: latest",
    ]);
  });

  it("starts a new conversation on !new, after the current run", async () => {
    const reply = vi.fn<Agent["reply"]>(async () => "ok");
    const { bot, chat, reset } = setup({ reply });
    await bot.handleSync(
      timeline(text(ALICE, "first"), text(ALICE, " !new ")),
      false,
    );
    await bot.drain();
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledWith(ROOM);
    expect(chat.sendText).toHaveBeenLastCalledWith(ROOM, NEW_SESSION_NOTICE);
  });

  it("keeps an image without caption pending until the text that carries it runs", async () => {
    const state = BotState.inMemory();
    const { bot } = setup(undefined, {}, state);
    await bot.handleSync(
      timeline(
        withId(
          {
            type: "m.room.message",
            sender: ALICE,
            content: {
              msgtype: "m.image",
              body: "shot.png",
              url: "mxc://localhost/abc",
              info: { mimetype: "image/png" },
            },
          },
          "$image",
        ),
      ),
      false,
    );
    await bot.drain();
    expect(state.pending()).toEqual([[ROOM, ["$image"]]]);

    await bot.handleSync(
      timeline(withId(text(ALICE, "what?"), "$text")),
      false,
    );
    await bot.drain();
    expect(state.pending()).toEqual([]);
    expect(state.isKnown(ROOM, "$image")).toBe(true);
  });
});

describe("stripReplyFallback", () => {
  it("drops a quoted reply fallback and keeps everything else", () => {
    expect(stripReplyFallback("> <@pi:localhost> Sure?\n\nyes")).toBe("yes");
    expect(stripReplyFallback("> a quote\nno blank line")).toBe(
      "> a quote\nno blank line",
    );
    expect(stripReplyFallback("plain")).toBe("plain");
  });
});

describe("resolveAnswer", () => {
  it("maps a number to its option and keeps free answers", () => {
    const options = ["staging", "production"];
    expect(resolveAnswer("1", options)).toBe("staging");
    expect(resolveAnswer(" 2 ", options)).toBe("production");
    expect(resolveAnswer("3", options)).toBe("3");
    expect(resolveAnswer("staging please", options)).toBe("staging please");
    expect(resolveAnswer("1", undefined)).toBe("1");
  });
});
