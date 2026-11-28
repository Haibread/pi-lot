import { afterEach, describe, expect, test } from "bun:test";
import type { ClientInput, Proposal, TerminalOutput } from "@pi-lot/protocol";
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

const PROPOSAL: Proposal = {
  id: "0a1b2c",
  class: "click",
  summary: "Set budget in hub.yaml.",
  file: "hub.yaml",
  diff: "@@ -1,2 +1,2 @@\n budget:\n-  daily: 3\n+  daily: 5",
  widens: [],
  policies: [],
  undoes: null,
  hash: "a".repeat(64),
  createdAt: 0,
  change: { kind: "config", section: "budget", value: { daily: 5 } },
};

const servers: Array<{ stop: (force: boolean) => void }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop(true);
  }
});

// A stand-in for the hub's /terminal endpoint: it checks the token as the hub does, and lets the
// test answer what the terminal sends.
function fakeHub(
  onInput: (input: ClientInput, reply: (output: TerminalOutput) => void) => void,
  proposals: Proposal[] = [],
) {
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
        socket.send(JSON.stringify({ type: "proposals", proposals }));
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
            changes: null,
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
            changes: null,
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

  test("prints the pending proposals with their diff", async () => {
    const passkey = { ...PROPOSAL, id: "ffffff", class: "passkey" as const, widens: ["looser"] };
    const hub = fakeHub(() => {}, [PROPOSAL, passkey]);
    const lines: string[] = [];
    const code = await run({
      url: hub.url,
      token: TOKEN,
      command: { kind: "proposals" },
      delivery: "steer",
      publicUrl: "https://hub.example",
      input: typed().input,
      write: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(lines).toEqual([
      "",
      "0a1b2c  Set budget in hub.yaml. (hub.yaml)",
      "    @@ -1,2 +1,2 @@",
      "     budget:",
      "    -  daily: 3",
      "    +  daily: 5",
      "",
      "ffffff  Set budget in hub.yaml. (hub.yaml)",
      "    @@ -1,2 +1,2 @@",
      "     budget:",
      "    -  daily: 3",
      "    +  daily: 5",
      "  widens: looser",
      "  confirm it with your passkey in the web interface: https://hub.example/#proposal/ffffff",
    ]);
  });

  test("applies a proposal with the hash it showed, only once the owner types yes", async () => {
    const hub = fakeHub(
      (input, reply) => {
        if (input.type === "proposal.apply") {
          reply({ type: "notice", text: "Applied proposal 0a1b2c as change #1." });
          reply({ type: "proposals", proposals: [] });
        }
      },
      [PROPOSAL],
    );
    const keyboard = typed();
    const lines: string[] = [];
    const done = run({
      url: hub.url,
      token: TOKEN,
      command: { kind: "apply", id: "0a1b2c" },
      delivery: "steer",
      input: keyboard.input,
      write: (line) => lines.push(line),
    });
    await until(() => lines.includes("Type yes to apply exactly this change:"));
    expect(hub.inputs).toEqual([]);
    keyboard.push("yes");
    expect(await done).toBe(0);
    expect(hub.inputs).toEqual([{ type: "proposal.apply", id: "0a1b2c", hash: "a".repeat(64) }]);
    expect(lines.at(-1)).toBe("notice: Applied proposal 0a1b2c as change #1.");

    const declined = typed();
    const other: string[] = [];
    const answer = run({
      url: fakeHub(() => {}, [PROPOSAL]).url,
      token: TOKEN,
      command: { kind: "apply", id: "0a1b2c" },
      delivery: "steer",
      input: declined.input,
      write: (line) => other.push(line),
    });
    await until(() => other.includes("Type yes to apply exactly this change:"));
    declined.push("no");
    expect(await answer).toBe(0);
    expect(other.at(-1)).toBe("Not applied.");
  });

  test("refuses to apply an unknown proposal, or one that takes a passkey", async () => {
    const passkey = { ...PROPOSAL, class: "passkey" as const, widens: ["looser"] };
    const hub = fakeHub(() => {}, [passkey]);
    const lines: string[] = [];
    const run1 = await run({
      url: hub.url,
      token: TOKEN,
      command: { kind: "apply", id: "0a1b2c" },
      delivery: "steer",
      input: typed().input,
      write: (line) => lines.push(line),
    });
    expect(run1).toBe(1);
    expect(lines.at(-1)).toBe("  confirm it with your passkey in the web interface");
    expect(hub.inputs).toEqual([]);
    const missing: string[] = [];
    const run2 = await run({
      url: hub.url,
      token: TOKEN,
      command: { kind: "apply", id: "999999" },
      delivery: "steer",
      input: typed().input,
      write: (line) => missing.push(line),
    });
    expect(run2).toBe(1);
    expect(missing).toEqual(["error: no proposal 999999 is pending."]);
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
