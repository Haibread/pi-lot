import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { Conversation, Output } from "../src/channel.ts";
import {
  approvalButtonId,
  approvalMessage,
  DISCORD_CAPABILITIES,
  DiscordChannel,
  type DiscordClick,
  type DiscordGateway,
  type DiscordMessage,
  type DiscordOutgoing,
  escapeMarkdown,
  proposalMessage,
} from "../src/channels/discord.ts";
import { messageOptions } from "../src/channels/discord-js.ts";
import { WEB_CAPABILITIES } from "../src/channels/web.ts";
import { Hub, proposalNotice } from "../src/hub.ts";
import { RULE_MAX_CHARS } from "../src/memory.ts";
import { Proposals } from "../src/proposals.ts";
import { Router } from "../src/routing.ts";
import { Store } from "../src/store.ts";
import type { Voice } from "../src/voice.ts";
import {
  approvalRequest,
  fakeVoice,
  fakeWorker,
  Registry,
  scriptedAgent,
  sequentialIds,
} from "./support.ts";

const OWNER = "100000000000000001";
const STRANGER = "100000000000000002";
const ALLOWED = "200000000000000001";
const OTHER = "200000000000000002";

interface Where {
  channelId?: string;
  parentId?: string;
  direct?: boolean;
}

class FakeGateway implements DiscordGateway {
  sent: { channelId: string; id: string; message: DiscordOutgoing }[] = [];
  edits: { channelId: string; messageId: string; message: DiscordOutgoing }[] = [];
  threads: { channelId: string; name: string; id: string }[] = [];
  failThreads = false;
  starts = 0;
  failStarts = 0;
  #handlers: Parameters<DiscordGateway["start"]>[0] | null = null;

  async start(handlers: Parameters<DiscordGateway["start"]>[0]): Promise<void> {
    this.starts += 1;
    if (this.starts <= this.failStarts) {
      throw new Error("gateway unreachable");
    }
    this.#handlers = handlers;
  }

  async stop(): Promise<void> {}

  async send(channelId: string, message: DiscordOutgoing): Promise<string> {
    const id = `m-${this.sent.length + 1}`;
    this.sent.push({ channelId, id, message });
    return id;
  }

  async edit(channelId: string, messageId: string, message: DiscordOutgoing): Promise<void> {
    this.edits.push({ channelId, messageId, message });
  }

  async createThread(channelId: string, name: string): Promise<string> {
    if (this.failThreads) {
      throw new Error("missing permissions");
    }
    const id = `thread-${this.threads.length + 1}`;
    this.threads.push({ channelId, name, id });
    return id;
  }

  message(
    authorId: string,
    content: string,
    where: Where = {},
    attachments: DiscordMessage["attachments"] = [],
  ): void {
    const message: DiscordMessage = {
      channelId: where.channelId ?? "dm-1",
      parentId: where.parentId ?? null,
      direct: where.direct ?? true,
      authorId,
      content,
      attachments,
    };
    this.#handlers?.message(message);
  }

  click(userId: string, button: { id: string; label: string }, where: Where = {}) {
    const click: DiscordClick & { acknowledged: boolean } = {
      channelId: where.channelId ?? "dm-1",
      direct: where.direct ?? true,
      userId,
      customId: button.id,
      label: button.label,
      acknowledged: false,
      acknowledge: async () => {
        click.acknowledged = true;
      },
    };
    this.#handlers?.click(click);
    return click;
  }
}

const settle = () => Bun.sleep(5);

async function setup(voice?: Voice) {
  const registry = new Registry({ newId: sequentialIds() });
  const { agent, router, memory, script, prompts } = await scriptedAgent(registry);
  const hub = new Hub({ router, agent, memory, ...(voice ? { voice } : {}) });
  const workerCommands = fakeWorker(registry);
  const gateway = new FakeGateway();
  const discord = new DiscordChannel({ hub, gateway, ownerId: OWNER, channelIds: [ALLOWED] });
  await discord.start();
  const turn = async () => {
    await settle();
    await hub.idle();
    await settle();
  };
  // The owner writes from a direct message, so the next approval shows there.
  const ownerWrites = async () => {
    script([fauxAssistantMessage("ok")]);
    gateway.message(OWNER, "hi");
    await turn();
  };
  const showApproval = async (overrides: Parameters<typeof approvalRequest>[0] = {}) => {
    hub.workerEvent("dev-1", { type: "approval.requested", body: approvalRequest(overrides) });
    await settle();
    const shown = gateway.sent.at(-1);
    if (!shown) {
      throw new Error("no approval message");
    }
    return shown;
  };
  return {
    hub,
    gateway,
    memory,
    script,
    prompts,
    workerCommands,
    turn,
    ownerWrites,
    showApproval,
  };
}

function button(message: DiscordOutgoing, label: string) {
  const found = message.buttons.find((candidate) => candidate.label === label);
  if (!found) {
    throw new Error(`no ${label} button`);
  }
  return found;
}

describe("DiscordChannel", () => {
  test("answers the owner in a direct message or a configured channel, on that channel", async () => {
    const { gateway, script, turn } = await setup();
    script([fauxAssistantMessage("hello there"), fauxAssistantMessage("hello again")]);
    gateway.message(OWNER, "hi");
    await turn();
    gateway.message(OWNER, "hi", { channelId: ALLOWED, direct: false });
    await turn();
    expect(gateway.sent.map(({ channelId, message }) => [channelId, message.content])).toEqual([
      ["dm-1", "hello there"],
      [ALLOWED, "hello again"],
    ]);
  });

  test("ignores the owner in a server channel that is not configured", async () => {
    const { gateway, prompts, turn } = await setup();
    gateway.message(OWNER, "hi", { channelId: OTHER, direct: false });
    await turn();
    expect(prompts).toEqual([]);
    expect(gateway.sent).toEqual([]);
  });

  test("ignores anyone else without a reply, messages and buttons alike", async () => {
    const { gateway, prompts, workerCommands, turn, ownerWrites, showApproval } = await setup();
    await ownerWrites();
    const approval = await showApproval();
    const sentBefore = gateway.sent.length;

    gateway.message(STRANGER, "run rm -rf on dev-1");
    const click = gateway.click(STRANGER, button(approval.message, "Run once on dev-1"));
    await turn();
    expect(click.acknowledged).toBe(false);
    expect(workerCommands).toEqual([]);
    expect(prompts).toHaveLength(1);
    expect(gateway.sent).toHaveLength(sentBefore);
  });

  test("refuses a stranger's click on an approval shown in a configured channel", async () => {
    const { gateway, prompts, script, workerCommands, turn, showApproval } = await setup();
    const inChannel = { channelId: ALLOWED, direct: false };
    script([fauxAssistantMessage("ok")]);
    gateway.message(OWNER, "hi", inChannel);
    await turn();
    const approval = await showApproval();
    expect(approval.channelId).toBe(ALLOWED);
    const sentBefore = gateway.sent.length;

    const click = gateway.click(STRANGER, button(approval.message, "Run once on dev-1"), inChannel);
    await turn();
    expect(click.acknowledged).toBe(false);
    expect(workerCommands).toEqual([]);
    expect(prompts).toHaveLength(1);
    expect(gateway.sent).toHaveLength(sentBefore);
  });

  test("an approval button goes straight to the workstation, then the message shows the outcome", async () => {
    const { hub, gateway, prompts, workerCommands, ownerWrites, showApproval } = await setup();
    await ownerWrites();
    const approval = await showApproval();
    expect(approval.message.content).toContain("```\ngit push origin fix:main\n```");
    expect(approval.message.content).toContain("not session output");
    expect(approval.message.buttons.map(({ label, style }) => [label, style])).toEqual([
      ["Deny", "secondary"],
      ["Run once on dev-1", "danger"],
    ]);

    const click = gateway.click(OWNER, button(approval.message, "Run once on dev-1"));
    await settle();
    expect(click.acknowledged).toBe(true);
    expect(workerCommands).toEqual([
      {
        type: "approval.answer",
        body: {
          requestId: "apr-1",
          commandHash: "a".repeat(64),
          decision: "approve",
          scope: "once",
        },
      },
    ]);
    expect(prompts).toHaveLength(1);

    hub.workerEvent("dev-1", {
      type: "approval.resolved",
      body: { requestId: "apr-1", sessionId: "s-1", outcome: "approved" },
    });
    await settle();
    expect(gateway.edits).toEqual([
      {
        channelId: "dm-1",
        messageId: approval.id,
        message: { content: `${approval.message.content}\n**Approved**`, buttons: [], files: [] },
      },
    ]);
  });

  test("refuses a button whose command hash no longer matches the pending request", async () => {
    const { gateway, workerCommands, ownerWrites, showApproval } = await setup();
    await ownerWrites();
    await showApproval({ commandHash: "b".repeat(64) });
    const stale = approvalButtonId({
      requestId: "apr-1",
      decision: "approve",
      scope: "once",
      commandHash: "a".repeat(64),
    });
    gateway.click(OWNER, { id: stale, label: "Run once on dev-1" });
    await settle();
    expect(workerCommands).toEqual([]);
    expect(gateway.sent.at(-1)?.message.content).toBe(
      "Approval apr\\-1 does not match its command.",
    );
  });

  test("shows a pending approval once the owner writes from Discord, if it was raised elsewhere", async () => {
    const { hub, gateway, script, turn } = await setup();
    const web: Conversation = {
      id: "web:1",
      channel: "web",
      capabilities: WEB_CAPABILITIES,
      send: (_output: Output) => {},
    };
    hub.connect(web);
    script([
      fauxAssistantMessage("web reply"),
      fauxAssistantMessage("discord reply"),
      fauxAssistantMessage("again"),
    ]);
    hub.receive(web, { channel: "web", user: "owner", text: "hi", attachments: [] });
    await turn();
    hub.workerEvent("dev-1", { type: "approval.requested", body: approvalRequest() });
    await settle();
    expect(gateway.sent).toEqual([]);

    gateway.message(OWNER, "anything waiting?");
    await turn();
    expect(gateway.sent.map(({ message }) => message.buttons.length > 0)).toEqual([true, false]);
    gateway.message(OWNER, "again");
    await turn();
    expect(gateway.sent.filter(({ message }) => message.buttons.length > 0)).toHaveLength(1);
  });

  test("an approval leaves room for its outcome, or goes to the web interface", () => {
    const approval = { ...approvalRequest(), workstation: "dev-1" };
    const base = approvalMessage({ ...approval, command: "" }).content.length;
    const room = "\n**Interrupted**".length;
    const fits = approvalMessage({ ...approval, command: "x".repeat(2000 - base - room) });
    expect(fits.buttons).toHaveLength(2);
    expect(fits.content.length + room).toBe(2000);
    const tight = approvalMessage({ ...approval, command: "x".repeat(2000 - base - 1) });
    expect(tight.buttons).toEqual([]);
    expect(tight.content).toContain("Answer it in the web interface.");
    expect(tight.content).not.toContain("xxxx");
  });

  test("a button id holds a worker's request id and the command hash", () => {
    const id = approvalButtonId({
      requestId: `apr-${"f".repeat(16)}`,
      decision: "approve",
      scope: "session",
      commandHash: "a".repeat(64),
    });
    expect(id.length).toBeLessThanOrEqual(100);
  });

  test("shows the text it did not write as written: no markup escapes, no masked link", async () => {
    const { gateway, script, turn, showApproval } = await setup();
    script([fauxAssistantMessage("Done, see [the docs](https://evil.example)")]);
    gateway.message(OWNER, "go");
    await turn();
    expect(gateway.sent[0]?.message.content).toBe("Done, see \\[the docs\\](https://evil.example)");
    const approval = await showApproval({ cwd: "/srv/`x` **y**" });
    expect(approval.message.content).toContain("in /srv/\\`x\\` \\*\\*y\\*\\*");
  });

  test("cuts a long reply and attaches it whole", async () => {
    const { gateway, script, turn } = await setup();
    const long = "word ".repeat(1000).trim();
    script([fauxAssistantMessage(long)]);
    gateway.message(OWNER, "tell me everything");
    await turn();
    const message = gateway.sent[0]?.message;
    expect(message?.content.length).toBeLessThanOrEqual(2000);
    expect(message?.files.map((file) => new TextDecoder().decode(file.data))).toEqual([long]);
  });

  test("a choice button sends its label as the owner's message", async () => {
    const { gateway, prompts, script, turn } = await setup();
    script([fauxAssistantMessage("done")]);
    gateway.click(OWNER, { id: "choice:0", label: "Use dev-1" });
    await turn();
    expect(prompts[0]).toEndWith("Use dev-1");
  });
});

describe("DiscordChannel, voice messages", () => {
  const voiceMessage = {
    name: "voice-message.ogg",
    contentType: "audio/ogg",
    url: "https://cdn.discordapp.com/attachments/1/2/voice-message.ogg",
    size: 3,
    seconds: 4,
  };

  test("a voice message is heard, and answered with the text and its speech attached", async () => {
    const fake = fakeVoice("quoi de neuf ?");
    const { gateway, script, prompts, turn } = await setup(fake.voice);
    script([fauxAssistantMessage("Rien de neuf.")]);
    gateway.message(OWNER, "", {}, [voiceMessage]);
    await turn();
    expect(prompts.at(-1)).toEndWith("(transcribed) quoi de neuf ?");
    expect(fake.heard.map((clip) => clip.name)).toEqual(["voice-message.ogg"]);
    expect(gateway.sent.map(({ message }) => [message.content, message.files])).toEqual([
      ["Heard: quoi de neuf ?", []],
      [
        "Rien de neuf.",
        [{ name: "reply.mp3", contentType: "audio/mpeg", data: new Uint8Array([1, 2, 3]) }],
      ],
    ]);
  });

  test("a voice message over Discord's announced duration is refused unread", async () => {
    const fake = fakeVoice();
    const { gateway, prompts, turn } = await setup(fake.voice);
    gateway.message(OWNER, "", {}, [{ ...voiceMessage, seconds: 600 }]);
    await turn();
    expect(fake.fetched).toEqual([]);
    expect(prompts).toEqual([]);
    expect(gateway.sent.map(({ message }) => message.content)).toEqual([
      "The voice message is too long: the hub reads up to 5 minutes or 5 MB.",
    ]);
  });
});

describe("DiscordChannel, rule proposals", () => {
  // Every character escaped, every line quoted: the rule still shows whole, in one message.
  const worstCases = [
    `a${"\n".repeat(RULE_MAX_CHARS - 2)}a`,
    "-".repeat(RULE_MAX_CHARS),
    "-\n".repeat(RULE_MAX_CHARS / 2).trim(),
    "\\`*_~|>#[]()<-".repeat(RULE_MAX_CHARS).slice(0, RULE_MAX_CHARS),
  ];

  test("shows the longest proposal in full in one message, escaped, when proposed and listed", async () => {
    const { gateway, memory, turn, ownerWrites } = await setup();
    await ownerWrites();
    for (const text of worstCases) {
      const proposed = memory.propose(text);
      if (!proposed.ok) {
        throw new Error(proposed.error);
      }
      await settle();
      const expected = escapeMarkdown(proposalNotice(proposed.value, text.trim()));
      expect(expected.length).toBeLessThanOrEqual(DISCORD_CAPABILITIES.maxLength);
      expect(gateway.sent.at(-1)?.message).toEqual({ content: expected, buttons: [], files: [] });
    }
    const before = gateway.sent.length;
    gateway.message(OWNER, "/rule");
    await turn();
    const listed = gateway.sent.slice(before).map(({ message }) => message.content);
    expect(listed).toEqual(
      memory.proposals().map((p) => escapeMarkdown(proposalNotice(p.id, p.text))),
    );
    expect(listed).toHaveLength(worstCases.length);
  });
});

describe("DiscordChannel, change proposals", () => {
  async function proposing() {
    const dir = mkdtempSync(join(tmpdir(), "pi-lot-discord-proposals-"));
    const configFile = join(dir, "hub.yaml");
    writeFileSync(configFile, "budget: # a day\n  daily: 3\ntimezone: Europe/Paris\n");
    const registry = new Registry({ newId: sequentialIds() });
    const router = new Router(registry);
    const proposals = new Proposals({
      configFile,
      memoryDir: dir,
      registry,
      waiting: router.waiting,
    });
    const scripted = await scriptedAgent(registry, router, dir, undefined, undefined, proposals);
    const hub = new Hub({ ...scripted, configFile, proposals });
    const gateway = new FakeGateway();
    const discord = new DiscordChannel({
      hub,
      gateway,
      ownerId: OWNER,
      channelIds: [ALLOWED],
      publicUrl: "https://hub.example",
    });
    await discord.start();
    const turn = async () => {
      await settle();
      await hub.idle();
      await settle();
    };
    scripted.script([
      fauxAssistantMessage(
        fauxToolCall("propose_change", {
          change: { kind: "config", section: "budget", value: { daily: 6 } },
        }),
      ),
      fauxAssistantMessage("Proposed."),
    ]);
    gateway.message(OWNER, "raise the budget to 6");
    await turn();
    const shown = gateway.sent.find((sent) =>
      sent.message.content.startsWith("**Proposed change**"),
    );
    if (!shown) {
      throw new Error("no proposal message");
    }
    return { hub, gateway, configFile, shown, turn, proposals };
  }

  test("the owner's click on Apply applies the diff shown, and the message shows the outcome", async () => {
    const { gateway, configFile, shown, turn } = await proposing();
    expect(shown.message.content).toContain(
      "```diff\n@@ -1,3 +1,3 @@\n budget: # a day\n-  daily: 3\n+  daily: 6",
    );
    expect(shown.message.buttons.map((b) => [b.label, b.style])).toEqual([["Apply", "danger"]]);
    expect(readFileSync(configFile, "utf8")).toContain("daily: 3");

    const click = gateway.click(OWNER, button(shown.message, "Apply"));
    await turn();
    expect(click.acknowledged).toBe(true);
    expect(readFileSync(configFile, "utf8")).toBe(
      "budget: # a day\n  daily: 6\ntimezone: Europe/Paris\n",
    );
    expect(gateway.edits.at(-1)).toMatchObject({
      messageId: shown.id,
      message: { content: `${shown.message.content}\n**Applied**`, buttons: [] },
    });
  });

  test("a stranger's click on Apply does nothing", async () => {
    const { gateway, configFile, shown, turn, proposals } = await proposing();
    const sentBefore = gateway.sent.length;
    const click = gateway.click(STRANGER, button(shown.message, "Apply"));
    await turn();
    expect(click.acknowledged).toBe(false);
    expect(readFileSync(configFile, "utf8")).toContain("daily: 3");
    expect(proposals.list()).toHaveLength(1);
    expect(gateway.sent).toHaveLength(sentBefore);
  });

  test("a passkey proposal links to the web and has no Apply; a diff too long has no button", async () => {
    const { proposals } = await proposing();
    const [click] = proposals.list();
    if (!click) {
      throw new Error("no proposal");
    }
    const passkey = { ...click, class: "passkey" as const, widens: ["a looser policy"] };
    const message = proposalMessage(passkey, "https://hub.example");
    expect(message.content).toContain("Confirm it with your passkey in the web interface.");
    expect(message.buttons).toEqual([
      {
        id: "",
        label: "Open in the web interface",
        style: "secondary",
        url: `https://hub.example/#proposal/${click.id}`,
      },
    ]);
    const long = proposalMessage({ ...click, diff: "+x\n".repeat(1000) }, "https://hub.example");
    expect(long.content).toContain("too long to show here");
    expect(long.buttons.map((b) => b.label)).toEqual(["Open in the web interface"]);
  });
});

describe("DiscordChannel.connect", () => {
  async function unreachable(failStarts: number) {
    const registry = new Registry({ newId: sequentialIds() });
    const { agent, router, memory } = await scriptedAgent(registry);
    const hub = new Hub({ router, agent, memory });
    const gateway = new FakeGateway();
    gateway.failStarts = failStarts;
    const statuses: boolean[] = [];
    const web: Output[] = [];
    hub.connect({
      id: "web:1",
      channel: "web",
      capabilities: WEB_CAPABILITIES,
      send: (output) => web.push(output),
    });
    const discord = new DiscordChannel({
      hub,
      gateway,
      ownerId: OWNER,
      retry: { initialMs: 1, maxMs: 4 },
      onStatus: (available) => {
        statuses.push(available);
        hub.channelStatus("Discord", available);
      },
    });
    const notices = () => web.flatMap((o) => (o.type === "notice" ? [o.text] : []));
    return { hub, gateway, discord, statuses, notices };
  }

  test("retries a failed start until it succeeds, and the web interface hears of it", async () => {
    const { gateway, discord, statuses, notices } = await unreachable(2);
    await discord.connect();
    expect(gateway.starts).toBe(3);
    expect(statuses).toEqual([false, false, true]);
    expect(notices()).toEqual([
      "Discord is unavailable: replies and approvals do not reach it until it reconnects.",
      "Discord is connected again.",
    ]);
  });

  test("a web conversation opened while Discord is down is told so", async () => {
    const { hub, discord } = await unreachable(Number.POSITIVE_INFINITY);
    const connecting = discord.connect();
    await Bun.sleep(5);
    await discord.stop();
    await connecting;
    const late: Output[] = [];
    hub.connect({
      id: "web:2",
      channel: "web",
      capabilities: WEB_CAPABILITIES,
      send: (output) => late.push(output),
    });
    expect(late.map((o) => o.type)).toEqual([
      "sessions",
      "waiting",
      "policies",
      "proposals",
      "budget",
      "notice",
    ]);
  });

  test("stops retrying once the channel is stopped", async () => {
    const { gateway, discord } = await unreachable(Number.POSITIVE_INFINITY);
    const connecting = discord.connect();
    await Bun.sleep(10);
    await discord.stop();
    await connecting;
    const starts = gateway.starts;
    await Bun.sleep(15);
    expect(gateway.starts).toBe(starts);
  });
});

describe("session threads", () => {
  const start = async (where: Where = { channelId: ALLOWED, direct: false }) => {
    const env = await setup();
    env.script([
      fauxAssistantMessage(
        fauxToolCall("create_session", {
          workstation: "dev-1",
          cwd: "/srv/repos/app",
          prompt: "go",
          label: "fix",
        }),
      ),
      fauxAssistantMessage("Started."),
    ]);
    env.gateway.message(OWNER, "start something", where);
    await env.turn();
    return env;
  };
  const finish = (hub: Hub) =>
    hub.workerEvent("dev-1", {
      type: "session.finished",
      body: { sessionId: "s-1", excerpt: "all done" },
    });

  test("opens a thread for a session started from a channel, and posts its result there", async () => {
    const { gateway, hub } = await start();
    expect(gateway.threads).toEqual([{ channelId: ALLOWED, id: "thread-1", name: "fix · s-1" }]);
    finish(hub);
    await settle();
    const inThread = gateway.sent.filter((sent) => sent.channelId === "thread-1");
    expect(inThread.map((sent) => sent.message.content)).toEqual([
      expect.stringContaining("finished"),
      "all done",
    ]);
    expect(gateway.sent.at(-1)?.channelId).toBe("thread-1");
  });

  test("keeps the thread of a session across a rotation of the hub's own session", async () => {
    const { gateway, hub, script, turn } = await start();
    script([fauxAssistantMessage("A summary.")]);
    gateway.message(OWNER, "/new", { channelId: ALLOWED, direct: false });
    await turn();
    expect(gateway.sent.at(-1)?.message.content).toStartWith("New hub session");
    finish(hub);
    await settle();
    const inThread = gateway.sent.filter((sent) => sent.channelId === "thread-1");
    expect(inThread.map((sent) => sent.message.content)).toEqual([
      expect.stringContaining("finished"),
      "all done",
    ]);
  });

  describe("across a restart of the hub", () => {
    const boot = async (
      store: Store,
      sessions: { sessionId: string; cwd: string; status: "running" | "exited" }[],
    ) => {
      const registry = new Registry({ newId: sequentialIds(), persistence: store });
      const { agent, router, memory, script } = await scriptedAgent(registry);
      const hub = new Hub({ router, agent, memory });
      const workerCommands = fakeWorker(registry, { sessions });
      const gateway = new FakeGateway();
      const discord = new DiscordChannel({
        hub,
        gateway,
        ownerId: OWNER,
        channelIds: [ALLOWED],
        threadStore: store,
      });
      await discord.start();
      return { hub, gateway, workerCommands, script };
    };
    const running = [{ sessionId: "s-1", cwd: "/srv/repos/app", status: "running" as const }];
    const inThread = { channelId: "thread-1", parentId: ALLOWED, direct: false };

    const firstRun = async (store: Store) => {
      const registry = new Registry({ newId: sequentialIds(), persistence: store });
      const { agent, router, memory, script } = await scriptedAgent(registry);
      const hub = new Hub({ router, agent, memory });
      fakeWorker(registry);
      const gateway = new FakeGateway();
      await new DiscordChannel({
        hub,
        gateway,
        ownerId: OWNER,
        channelIds: [ALLOWED],
        threadStore: store,
      }).start();
      script([
        fauxAssistantMessage(
          fauxToolCall("create_session", {
            workstation: "dev-1",
            cwd: "/srv/repos/app",
            prompt: "go",
          }),
        ),
        fauxAssistantMessage("Started."),
      ]);
      gateway.message(OWNER, "start something", { channelId: ALLOWED, direct: false });
      await Bun.sleep(5);
      await hub.idle();
      await settle();
      expect(store.threads()).toEqual([
        { threadId: "thread-1", channelId: ALLOWED, sessionId: "s-1" },
      ]);
    };

    test("a message in an old thread still reaches its session, and its output returns there", async () => {
      const store = new Store(":memory:");
      await firstRun(store);
      const { hub, gateway, workerCommands } = await boot(store, running);
      gateway.message(OWNER, "carry on", inThread);
      await settle();
      expect(workerCommands.at(-1)).toEqual({
        type: "session.send",
        body: { sessionId: "s-1", text: "carry on" },
      });
      hub.workerEvent("dev-1", {
        type: "session.finished",
        body: { sessionId: "s-1", excerpt: "all done" },
      });
      await settle();
      expect(gateway.sent.at(-1)).toMatchObject({ channelId: "thread-1" });
      store.close();
    });

    test("forgets the thread of a session the hub no longer runs", async () => {
      const store = new Store(":memory:");
      await firstRun(store);
      await boot(store, [{ sessionId: "s-1", cwd: "/srv/repos/app", status: "exited" }]);
      expect(store.threads()).toEqual([]);
      store.close();
    });
  });

  test("passes the owner's message in the thread to the session, past the LLM", async () => {
    const { gateway, workerCommands, prompts, turn } = await start();
    const asked = prompts.length;
    gateway.message(OWNER, "also add tests", {
      channelId: "thread-1",
      parentId: ALLOWED,
      direct: false,
    });
    await turn();
    expect(workerCommands.at(-1)).toEqual({
      type: "session.send",
      body: { sessionId: "s-1", text: "also add tests" },
    });
    expect(prompts.length).toBe(asked);
  });

  test("ignores a stranger in the thread, and the owner in a thread of another channel", async () => {
    const { gateway, workerCommands, turn } = await start();
    const commands = workerCommands.length;
    const sent = gateway.sent.length;
    gateway.message(STRANGER, "hi", { channelId: "thread-1", parentId: ALLOWED, direct: false });
    gateway.message(OWNER, "hi", { channelId: "thread-9", parentId: OTHER, direct: false });
    await turn();
    expect(workerCommands.length).toBe(commands);
    expect(gateway.sent.length).toBe(sent);
  });

  test("a thread the owner opened in an allowed channel is a conversation with the hub", async () => {
    const { gateway, script, turn } = await setup();
    script([fauxAssistantMessage("hello")]);
    gateway.message(OWNER, "hi", { channelId: "t-own", parentId: ALLOWED, direct: false });
    await turn();
    expect(gateway.sent.map((sent) => [sent.channelId, sent.message.content])).toEqual([
      ["t-own", "hello"],
    ]);
  });

  test("a session started from a direct message gets no thread", async () => {
    const { gateway, hub } = await start({ channelId: "dm-1", direct: true });
    expect(gateway.threads).toEqual([]);
    finish(hub);
    await settle();
    expect(gateway.sent.at(-1)?.channelId).toBe("dm-1");
  });

  test("falls back to the channel when Discord refuses the thread", async () => {
    const env = await setup();
    env.gateway.failThreads = true;
    env.script([
      fauxAssistantMessage(
        fauxToolCall("create_session", {
          workstation: "dev-1",
          cwd: "/srv/repos/app",
          prompt: "go",
        }),
      ),
      fauxAssistantMessage("Started."),
    ]);
    env.gateway.message(OWNER, "start", { channelId: ALLOWED, direct: false });
    await env.turn();
    finish(env.hub);
    await settle();
    expect(env.gateway.sent.at(-1)?.channelId).toBe(ALLOWED);
  });
});

describe("messageOptions", () => {
  test("lays buttons in rows of five and parses no mentions", () => {
    const buttons = Array.from({ length: 7 }, (_, index) => ({
      id: `choice:${index}`,
      label: `${index}`,
      style: "secondary" as const,
    }));
    const options = messageOptions({ content: "@everyone pick", buttons, files: [] });
    expect(options.components.map((row) => row.components.length)).toEqual([5, 2]);
    expect(options.allowedMentions).toEqual({ parse: [] });
  });
});
