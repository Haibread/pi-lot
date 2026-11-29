import { afterEach, describe, expect, test } from "bun:test";
import type { ClientInput, TerminalOutput } from "@pi-lot/protocol";
import { CLOSE_REVOKED, run } from "../src/run.ts";

const TOKEN = "pilot_t_test-token";
const AT = "2026-11-28T10:00:00.000Z";
const SESSION = {
  sessionId: "s-1",
  workstation: "dev-1",
  cwd: "/repo",
  label: null,
  status: "idle",
  cost: 0,
  result: null,
  turn: null,
  context: null,
} as const;

const servers: Array<{ stop: (force: boolean) => void }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop(true);
  }
});

// A stand-in for the hub's /terminal endpoint: it checks the token as the hub does, and lets the
// test answer what the terminal sends.
function fakeHub(onInput: (input: ClientInput, reply: (output: TerminalOutput) => void) => void) {
  const seen: { authorization: string | null; url: string }[] = [];
  const inputs: ClientInput[] = [];
  const server = Bun.serve<{ ok: true }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      seen.push({ authorization: request.headers.get("authorization"), url: request.url });
      if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) {
        return new Response("unauthorized", { status: 401 });
      }
      return server.upgrade(request, { data: { ok: true } })
        ? undefined
        : new Response("no", { status: 400 });
    },
    websocket: {
      open(socket) {
        socket.send(JSON.stringify({ type: "sessions", sessions: [SESSION] }));
      },
      message(socket, message) {
        const input = JSON.parse(String(message)) as ClientInput;
        inputs.push(input);
        onInput(input, (output) => {
          if (output.type === "error" && output.text === "revoke") {
            socket.close(CLOSE_REVOKED, "revoked");
            return;
          }
          socket.send(JSON.stringify(output));
        });
      },
    },
  });
  servers.push(server);
  return { url: `ws://127.0.0.1:${server.port}/terminal`, seen, inputs };
}

// Lines typed by the owner, released one at a time by the test.
function typed() {
  const queue: Array<string | null> = [];
  let wake: (() => void) | null = null;
  const input: AsyncIterable<string> = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        const line = queue.shift();
        if (line === null || line === undefined) {
          return;
        }
        yield line;
      }
    },
  };
  const push = (line: string | null) => {
    queue.push(line);
    wake?.();
  };
  return { input, push };
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error("condition not reached in time");
    }
    await Bun.sleep(10);
  }
}

describe("terminal client", () => {
  test("lists the sessions with its token in a header, never in the URL", async () => {
    const hub = fakeHub(() => {});
    const lines: string[] = [];
    const code = await run({
      url: hub.url,
      token: TOKEN,
      command: { kind: "list" },
      delivery: "steer",
      input: typed().input,
      write: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(lines).toEqual(["s-1  idle  dev-1  /repo"]);
    expect(hub.seen).toHaveLength(1);
    expect(hub.seen[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(hub.seen[0]?.url).not.toContain(TOKEN);
  });

  test("with no token, sends no Authorization header at all", async () => {
    const hub = fakeHub(() => {});
    const code = await run({
      url: hub.url,
      token: null,
      command: { kind: "list" },
      delivery: "steer",
      input: typed().input,
      write: () => {},
    });
    expect(code).toBe(1);
    expect(hub.seen).toEqual([{ authorization: null, url: expect.any(String) }]);
  });

  test("follows a session, prints its activity, and sends each line typed", async () => {
    const hub = fakeHub((input, reply) => {
      if (input.type === "session.follow") {
        reply({
          type: "activity",
          reset: true,
          activity: {
            sessionId: "s-1",
            events: [],
            earlier: 0,
            context: null,
            turn: { startedAt: AT, endedAt: AT, from: null },
          },
        });
      }
      if (input.type === "session.send") {
        reply({
          type: "activity",
          reset: false,
          activity: {
            sessionId: "s-1",
            events: [{ kind: "text", at: AT, text: `ran ${input.text}` }],
            earlier: 0,
            context: null,
            turn: { startedAt: "2026-11-28T10:01:00.000Z", endedAt: null, from: "terminal" },
          },
        });
      }
    });
    const keyboard = typed();
    const lines: string[] = [];
    const done = run({
      url: hub.url,
      token: TOKEN,
      command: { kind: "follow", sessionId: "s-1" },
      delivery: "followUp",
      input: keyboard.input,
      write: (line) => lines.push(line),
    });
    await until(() => lines.includes("── turn ended 10:00:00"));
    keyboard.push("  ");
    keyboard.push("the tests");
    await until(() => lines.includes("  │ ran the tests"));
    keyboard.push(null);
    expect(await done).toBe(0);
    expect(hub.inputs).toEqual([
      { type: "session.follow", sessionId: "s-1" },
      { type: "session.send", sessionId: "s-1", text: "the tests", delivery: "followUp" },
    ]);
    expect(lines).toContain("── turn started 10:01:00, from the terminal");
  });

  test("chats with the hub: each line typed is a message, its replies quoted and escaped", async () => {
    const hub = fakeHub((input, reply) => {
      if (input.type === "message") {
        reply({ type: "queued", position: 1 });
        reply({ type: "reply", text: `Started s-2.\n\u001b[2Jdone with ${input.text}` });
        reply({ type: "notice", text: "Session s-2 on dev-1 finished." });
      }
    });
    const keyboard = typed();
    const lines: string[] = [];
    const done = run({
      url: hub.url,
      token: TOKEN,
      command: { kind: "chat" },
      delivery: "steer",
      input: keyboard.input,
      write: (line) => lines.push(line),
    });
    await until(() => lines.length > 0);
    keyboard.push(" ");
    keyboard.push("list the files");
    await until(() => lines.includes("notice: Session s-2 on dev-1 finished."));
    keyboard.push(null);
    expect(await done).toBe(0);
    expect(hub.inputs).toEqual([{ type: "message", text: "list the files" }]);
    expect(lines).toEqual([
      "Talking to the hub. Each line you type is sent to it; Ctrl-D quits.",
      "queued: position 1",
      "hub │ Started s-2.",
      "hub │ \\x1b[2Jdone with list the files",
      "notice: Session s-2 on dev-1 finished.",
    ]);
  });

  test("says when the token is refused, revoked, or the session unknown", async () => {
    const hub = fakeHub((input, reply) => {
      if (input.type === "session.send") {
        reply({ type: "error", text: "revoke" });
      }
    });
    const lines: string[] = [];
    const write = (line: string) => lines.push(line);
    const base = { url: hub.url, delivery: "steer", write } as const;
    expect(
      await run({
        ...base,
        token: "pilot_t_wrong",
        command: { kind: "list" },
        input: typed().input,
      }),
    ).toBe(1);
    expect(lines.at(-1)).toContain("refused the connection");

    expect(
      await run({
        ...base,
        token: TOKEN,
        command: { kind: "follow", sessionId: "s-9" },
        input: typed().input,
      }),
    ).toBe(1);
    expect(lines.at(-1)).toBe("error: the hub knows no session s-9.");

    const keyboard = typed();
    const following = run({
      ...base,
      token: TOKEN,
      command: { kind: "follow", sessionId: "s-1" },
      input: keyboard.input,
    });
    await until(() => hub.inputs.some((input) => input.type === "session.follow"));
    keyboard.push("go");
    expect(await following).toBe(1);
    expect(lines.at(-1)).toBe("error: this terminal's token was revoked.");
  });
});
