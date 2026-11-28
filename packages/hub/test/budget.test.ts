import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Budget, type Limits, NO_LIMITS } from "../src/budget.ts";
import type { Conversation, Output } from "../src/channel.ts";
import { WEB_CAPABILITIES } from "../src/channels/web.ts";
import { Hub } from "../src/hub.ts";
import { Router } from "../src/routing.ts";
import { Store } from "../src/store.ts";
import { approvalRequest, fakeWorker, Registry, scriptedAgent, sequentialIds } from "./support.ts";

const PARIS: Limits = {
  timezone: "Europe/Paris",
  dailyBudget: 10,
  quietHours: { from: "22:00", to: "07:00" },
  sessions: NO_LIMITS.sessions,
};

// November: Paris is UTC+1.
const at = (iso: string) => Date.parse(`2026-11-28T${iso}:00Z`);

function clock(start: string) {
  let now = at(start);
  return {
    now: () => now,
    set: (iso: string) => {
      now = at(iso);
    },
  };
}

describe("Budget", () => {
  test("adds up what was spent earlier the same local day", () => {
    const time = clock("08:00");
    const budget = new Budget(undefined, time.now);
    budget.configure(PARIS);
    budget.record(3);
    time.set("15:00");
    budget.record(2);
    expect(budget.spentToday()).toBe(5);
  });

  test("a new local day, in the zone and not in UTC, starts from zero", () => {
    const time = clock("22:00");
    const budget = new Budget(undefined, time.now);
    budget.configure(PARIS);
    budget.record(7);
    expect(budget.spentToday()).toBe(7);
    time.set("23:30");
    expect(budget.spentToday()).toBe(0);
  });

  test("refuses from the moment the spend reaches the budget, and says why", () => {
    const budget = new Budget();
    budget.configure(PARIS);
    budget.record(9.99);
    expect(budget.refusal()).toBeNull();
    budget.record(0.01);
    expect(budget.refusal()).toContain("daily budget of $10.00 is spent ($10.00 today)");
  });

  test("never refuses without a budget", () => {
    const budget = new Budget();
    budget.record(1000);
    expect(budget.refusal()).toBeNull();
    expect(budget.describe()).toBeNull();
  });

  test("quiet hours that cross midnight, read in their zone", () => {
    const time = clock("20:59");
    const budget = new Budget(undefined, time.now);
    budget.configure(PARIS);
    const states = ["20:59", "21:00", "22:00", "05:59", "06:00"].map((t) => {
      time.set(t);
      return budget.quiet();
    });
    // 21:00 UTC is 22:00 in Paris; 06:00 UTC is 07:00.
    expect(states).toEqual([false, true, true, true, false]);
  });

  test("quiet hours inside one day", () => {
    const time = clock("12:00");
    const budget = new Budget(undefined, time.now);
    budget.configure({
      timezone: "UTC",
      dailyBudget: null,
      quietHours: { from: "12:00", to: "14:00" },
      sessions: NO_LIMITS.sessions,
    });
    expect(budget.quiet()).toBe(true);
    time.set("14:00");
    expect(budget.quiet()).toBe(false);
  });

  test("status reports the spend, the budget and whether quiet hours are on", () => {
    const time = clock("12:00");
    const budget = new Budget(undefined, time.now);
    budget.configure(PARIS);
    budget.record(2.5);
    expect(budget.status()).toEqual({
      spent: 2.5,
      daily: 10,
      quietHours: { on: false, from: "22:00", to: "07:00" },
      timezone: "Europe/Paris",
    });
  });

  test("keeps the spend across a restart of the store", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-lot-budget-"));
    const time = clock("12:00");
    const first = new Store(join(dir, "hub.db"));
    new Budget(first, time.now).record(4);
    first.close();
    const second = new Store(join(dir, "hub.db"));
    const budget = new Budget(second, time.now);
    budget.configure(PARIS);
    expect(budget.spentToday()).toBe(4);
    second.close();
  });
});

type Recorded = Conversation & { received: Output[]; budgets: Output[] };

function client(id = "c1"): Recorded {
  const received: Output[] = [];
  const budgets: Output[] = [];
  return {
    id,
    channel: "test",
    capabilities: WEB_CAPABILITIES,
    received,
    budgets,
    send: (output) => {
      if (output.type === "budget") {
        budgets.push(output);
      } else if (
        output.type !== "sessions" &&
        output.type !== "waiting" &&
        output.type !== "policies" &&
        output.type !== "proposals"
      ) {
        received.push(output);
      }
    },
  };
}

async function setup(limits: Limits = PARIS, start = "12:00", configFile?: string) {
  const time = clock(start);
  const registry = new Registry({ newId: sequentialIds() });
  const budget = new Budget(undefined, time.now);
  budget.configure(limits);
  const scripted = await scriptedAgent(
    registry,
    new Router(registry, [], budget),
    configFile === undefined ? undefined : dirname(configFile),
  );
  const hub = new Hub({
    router: scripted.router,
    agent: scripted.agent,
    memory: scripted.memory,
    ...(configFile === undefined ? {} : { configFile }),
  });
  return { time, registry, budget, hub, ...scripted };
}

function finish(hub: Hub, cost: number, sessionId = "s-1"): void {
  hub.workerEvent("dev-1", {
    type: "session.finished",
    body: { sessionId, excerpt: "done", cost },
  });
}

function startSession(registry: Registry): void {
  registry.createSession({ worker: "dev-1", cwd: "/srv/repos/app", prompt: "go" });
}

describe("the budget in the hub", () => {
  test("adds up what sessions cost as deltas, not their cumulative figures", async () => {
    const { registry, hub, budget } = await setup();
    fakeWorker(registry);
    startSession(registry);
    finish(hub, 1.5);
    finish(hub, 4);
    finish(hub, 4);
    expect(budget.spentToday()).toBe(4);
  });

  test("refuses to start a session past the budget, visibly to the LLM", async () => {
    const { registry, hub, script } = await setup();
    const sent = fakeWorker(registry);
    startSession(registry);
    finish(hub, 10);
    sent.length = 0;
    let toolResult = "";
    script([
      fauxAssistantMessage(
        fauxToolCall("create_session", {
          workstation: "dev-1",
          cwd: "/srv/repos/app",
          prompt: "one more",
        }),
      ),
      (context) => {
        const last = context.messages.at(-1);
        if (last?.role === "toolResult") {
          toolResult = last.content.map((part) => ("text" in part ? part.text : "")).join("");
        }
        return fauxAssistantMessage("The budget is spent.");
      },
    ]);
    const c = client();
    hub.receive(c, { channel: "test", user: "owner", text: "go on", attachments: [] });
    await hub.idle();
    expect(sent).toEqual([]);
    expect(toolResult).toStartWith("Refused: the daily budget of $10.00 is spent");
  });

  test("still starts a session the next local day", async () => {
    const { registry, hub, time, router } = await setup();
    fakeWorker(registry);
    startSession(registry);
    finish(hub, 10);
    expect(
      router.createSession({ cwd: "/srv/repos/app", workstation: "dev-1", prompt: "x" }).ok,
    ).toBe(false);
    time.set("23:30");
    expect(
      router.createSession({ cwd: "/srv/repos/app", workstation: "dev-1", prompt: "x" }).ok,
    ).toBe(true);
  });

  test("tells the LLM the spend only when a budget is declared", async () => {
    const { registry, hub, script, prompts } = await setup();
    fakeWorker(registry);
    startSession(registry);
    finish(hub, 3);
    script([fauxAssistantMessage("ok")]);
    const c = client();
    hub.receive(c, { channel: "test", user: "owner", text: "hi", attachments: [] });
    await hub.idle();
    expect(prompts[0]).toContain("Daily budget: $3.00 of $10.00 spent today");
  });

  test("sends the budget when a conversation connects and after a spend", async () => {
    const { registry, hub } = await setup();
    fakeWorker(registry);
    startSession(registry);
    const c = client();
    hub.connect(c);
    expect(c.budgets.at(-1)).toMatchObject({ budget: { spent: 0, daily: 10 } });
    finish(hub, 2);
    await Promise.resolve();
    expect(c.budgets.at(-1)).toMatchObject({ budget: { spent: 2 } });
  });
});

describe("quiet hours in the hub", () => {
  async function quietSetup() {
    const setupResult = await setup(PARIS, "21:30");
    fakeWorker(setupResult.registry);
    startSession(setupResult.registry);
    const c = client();
    setupResult.hub.connect(c);
    return { ...setupResult, c };
  }

  test("holds a notice during quiet hours and delivers it when they end", async () => {
    const { hub, time, c } = await quietSetup();
    finish(hub, 1);
    expect(c.received).toEqual([]);
    time.set("05:59");
    hub.releaseNotices();
    expect(c.received).toEqual([]);
    time.set("06:00");
    hub.releaseNotices();
    expect(c.received).toEqual([{ type: "notice", text: "Session s-1 on dev-1 finished." }]);
    hub.releaseNotices();
    expect(c.received).toHaveLength(1);
  });

  test("holds the hub's alerts and channel notices too, in order", async () => {
    const { hub, time, c } = await quietSetup();
    hub.alert("the queue is full");
    hub.channelStatus("Discord", false);
    finish(hub, 1);
    expect(c.received).toEqual([]);
    time.set("06:30");
    hub.releaseNotices();
    expect(c.received.map((o) => ("text" in o ? o.text : ""))).toEqual([
      "the queue is full",
      expect.stringContaining("Discord is unavailable"),
      "Session s-1 on dev-1 finished.",
    ]);
  });

  test("approvals pass during quiet hours", async () => {
    const { hub, c } = await quietSetup();
    hub.workerEvent("dev-1", { type: "approval.requested", body: approvalRequest() });
    expect(c.received.map((o) => o.type)).toEqual(["approval", "notice"]);
  });

  test("notices pass outside quiet hours", async () => {
    const { hub, time, c } = await quietSetup();
    time.set("12:00");
    finish(hub, 1);
    expect(c.received).toEqual([{ type: "notice", text: "Session s-1 on dev-1 finished." }]);
  });

  test("tells live conversations when quiet hours begin and end", async () => {
    const { hub, time, c } = await quietSetup();
    expect(c.budgets.at(-1)).toMatchObject({ budget: { quietHours: { on: true } } });
    time.set("06:00");
    hub.releaseNotices();
    expect(c.budgets.at(-1)).toMatchObject({ budget: { quietHours: { on: false } } });
    time.set("21:00");
    hub.releaseNotices();
    expect(c.budgets.at(-1)).toMatchObject({ budget: { quietHours: { on: true } } });
  });

  test("/reload reads the limits again, and delivers what a lifted quiet period held", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-lot-limits-"));
    const configFile = join(dir, "hub.yaml");
    writeFileSync(
      configFile,
      "timezone: Europe/Paris\nquietHours:\n  from: '22:00'\n  to: '07:00'\n",
    );
    const { hub, registry, budget, c } = await (async () => {
      const result = await setup(NO_LIMITS, "21:30", configFile);
      fakeWorker(result.registry);
      startSession(result.registry);
      const conversation = client();
      result.hub.connect(conversation);
      return { ...result, c: conversation };
    })();
    hub.receive(c, { channel: "test", user: "owner", text: "/reload", attachments: [] });
    await hub.idle();
    expect(budget.quiet()).toBe(true);
    finish(hub, 1);
    const held = c.received.length;

    writeFileSync(configFile, "projects: []\n");
    hub.receive(c, { channel: "test", user: "owner", text: "/reload", attachments: [] });
    await hub.idle();
    expect(registry.sessions.size).toBe(1);
    expect(c.received.map((o) => ("text" in o ? o.text : ""))).toContain(
      "Session s-1 on dev-1 finished.",
    );
    expect(c.received.length).toBeGreaterThan(held);
  });
});
