import { describe, expect, test } from "bun:test";
import { type ClientOutput, emptyActivity } from "@pi-lot/protocol";
import { chatReducer, hubReplies, initialChat } from "../src/chat.ts";

describe("chatReducer", () => {
  test("holds the followed session's activity, merging each batch into the snapshot", () => {
    const at = "2026-11-28T10:00:00.000Z";
    const running = {
      kind: "tool" as const,
      id: "c1",
      at,
      tool: "bash",
      input: "ls",
      status: "running" as const,
      output: "",
    };
    const snapshot: ClientOutput = {
      type: "activity",
      reset: true,
      activity: { ...emptyActivity("s-1"), events: [running] },
    };
    const batch: ClientOutput = {
      type: "activity",
      reset: false,
      activity: {
        ...emptyActivity("s-1"),
        events: [{ ...running, status: "ok", output: "a" }],
        earlier: 1,
      },
    };
    const state = [snapshot, batch].reduce(
      (held, output) => chatReducer(held, { type: "received", output }),
      initialChat,
    );
    expect(state.activity?.events).toEqual([{ ...running, status: "ok", output: "a" }]);
    expect(state.activity?.earlier).toBe(1);
    expect(state.unread).toBe(0);
  });

  test("a verdict sticks to its reply, and a reloaded history brings it back", () => {
    const replied = chatReducer(initialChat, {
      type: "received",
      output: { type: "reply", text: "hello", id: 7 },
    });
    const rated = chatReducer(replied, {
      type: "rated",
      id: 7,
      feedback: { rating: "down", comment: "too vague" },
    });
    expect(rated.entries).toMatchObject([{ id: 7, feedback: { rating: "down" } }]);
    const reloaded = chatReducer(initialChat, {
      type: "received",
      output: {
        type: "history",
        entries: [
          {
            id: 7,
            at: 1,
            kind: "reply",
            channel: "web",
            text: "hello",
            feedback: { rating: "up", comment: null },
          },
        ],
      },
    });
    expect(reloaded.entries).toMatchObject([{ id: 7, feedback: { rating: "up" } }]);
  });

  test("a sent message waits until its reply arrives", () => {
    const sent = chatReducer(initialChat, { type: "sent", text: "hi" });
    expect(sent.waiting).toBe(1);
    const replied = chatReducer(sent, {
      type: "received",
      output: { type: "reply", text: "hello" },
    });
    expect(replied.waiting).toBe(0);
    expect(replied.entries).toEqual([
      { kind: "user", text: "hi" },
      { kind: "hub", text: "hello" },
    ]);
  });

  test("a notice shows without ending the wait", () => {
    const sent = chatReducer(initialChat, { type: "sent", text: "hi" });
    const noticed = chatReducer(sent, {
      type: "received",
      output: { type: "notice", text: "Session s-1 finished." },
    });
    expect(noticed.waiting).toBe(1);
    expect(noticed.entries.at(-1)).toEqual({ kind: "notice", text: "Session s-1 finished." });
  });

  test("an error ends the wait", () => {
    const sent = chatReducer(initialChat, { type: "sent", text: "hi" });
    const failed = chatReducer(sent, { type: "received", output: { type: "error", text: "nope" } });
    expect(failed.waiting).toBe(0);
  });
});

describe("budget", () => {
  test("the hub's budget replaces the previous one", () => {
    const budget = {
      spent: 3.2,
      daily: 20,
      quietHours: { on: true, from: "22:00", to: "07:00" },
      timezone: "Europe/Paris",
    };
    const state = chatReducer(initialChat, {
      type: "received",
      output: { type: "budget", budget },
    });
    expect(state.budget).toEqual(budget);
    expect(state.entries).toEqual([]);
  });
});

describe("approvals", () => {
  const approval = {
    requestId: "apr-5d21",
    sessionId: "s-1",
    tool: "bash",
    command: "git push origin main",
    cwd: "/repo",
    rule: { id: "push-protected-branch", description: "push to a protected branch" },
    sensitive: true,
    scopes: ["once" as const],
    commandHash: "a".repeat(64),
    requestedAt: "2026-11-28T14:06:00.000Z",
    workstation: "dev-laptop",
  };

  test("a pending approval shows once, even when the hub resends it", () => {
    const once = chatReducer(initialChat, {
      type: "received",
      output: { type: "approval", approval },
    });
    const twice = chatReducer(once, { type: "received", output: { type: "approval", approval } });
    expect(twice.approvals).toEqual([approval]);
  });

  test("a resolved approval leaves the list and is noted in the conversation", () => {
    const pending = chatReducer(initialChat, {
      type: "received",
      output: { type: "approval", approval },
    });
    const resolved = chatReducer(pending, {
      type: "received",
      output: { type: "approval.resolved", requestId: "apr-5d21", outcome: "denied" },
    });
    expect(resolved.approvals).toEqual([]);
    expect(resolved.entries).toEqual([{ kind: "notice", text: "Approval apr-5d21 denied." }]);
    expect(resolved.resolved).toEqual([{ approval, outcome: "denied" }]);
  });

  test("a disconnect drops the pending approvals, which the hub resends on reconnect", () => {
    const pending = chatReducer(initialChat, {
      type: "received",
      output: { type: "approval", approval },
    });
    expect(chatReducer(pending, { type: "connection", connected: false }).approvals).toEqual([]);
  });
});

describe("workstations", () => {
  test("the latest list from the hub replaces the previous one", () => {
    const pending = {
      publicKey: "k1",
      name: "dev-tower",
      code: "83T5-9E1M",
      role: null,
      status: "pending" as const,
      online: false,
      piVersion: "1.7.0",
      piMismatch: false,
      outbound: null,
      inbound: null,
      grants: [],
    };
    const first = chatReducer(initialChat, {
      type: "received",
      output: { type: "workstations", workstations: [pending] },
    });
    const approved = {
      ...pending,
      role: "dev" as const,
      status: "approved" as const,
      online: true,
    };
    const second = chatReducer(first, {
      type: "received",
      output: { type: "workstations", workstations: [approved] },
    });
    expect(second.workstations).toEqual([approved]);
  });
});

describe("chat drawer", () => {
  test("what the hub says while the chat is closed counts as unread until it opens", () => {
    const noticed = chatReducer(initialChat, {
      type: "received",
      output: { type: "notice", text: "dev-1 went offline." },
    });
    const replied = chatReducer(noticed, {
      type: "received",
      output: { type: "reply", text: "Done." },
    });
    expect(replied.unread).toBe(2);
    const opened = chatReducer(replied, { type: "chat", open: true });
    expect(opened.unread).toBe(0);
    const sent = chatReducer(opened, { type: "sent", text: "thanks" });
    const answered = chatReducer(sent, {
      type: "received",
      output: { type: "reply", text: "You're welcome." },
    });
    expect(answered.unread).toBe(0);
  });

  test("the hub's replies are listed in order", () => {
    const state = [
      { type: "reply", text: "one" },
      { type: "notice", text: "n" },
      { type: "reply", text: "two" },
    ].reduce(
      (s, output) => chatReducer(s, { type: "received", output: output as ClientOutput }),
      initialChat,
    );
    expect(hubReplies(state)).toEqual(["one", "two"]);
  });
});

describe("sessions", () => {
  test("the latest list from the hub replaces the previous one", () => {
    const session = {
      sessionId: "s-1",
      workstation: "dev-1",
      cwd: "/repo",
      label: null,
      status: "running" as const,
      cost: 0,
      result: null,
      turn: null,
      context: null,
    };
    const state = chatReducer(initialChat, {
      type: "received",
      output: { type: "sessions", sessions: [session] },
    });
    expect(state.sessions).toEqual([session]);
  });
});

describe("waiting requests", () => {
  test("the latest list from the hub replaces the previous one", () => {
    const request = {
      id: "w-1",
      workstations: ["dev-1"],
      project: null,
      cwd: "/repo",
      label: "bench",
      prompt: "run the benchmarks",
      createdAt: 0,
      expiresAt: 1,
      held: null,
    };
    const listed = chatReducer(initialChat, {
      type: "received",
      output: { type: "waiting", requests: [request] },
    });
    expect(listed.waitingRequests).toEqual([request]);
    const cleared = chatReducer(listed, {
      type: "received",
      output: { type: "waiting", requests: [] },
    });
    expect(cleared.waitingRequests).toEqual([]);
  });
});

describe("policy changes", () => {
  test("the hub's list of waiting loosenings replaces the page's", () => {
    const change = {
      workstation: "laptop",
      version: "abc1234",
      from: "a".repeat(64),
      to: "b".repeat(64),
      loosens: [
        { kind: "loosen" as const, directory: null, text: "A push to `master` no longer asks." },
      ],
      hardened: [],
    };
    const listed = chatReducer(initialChat, {
      type: "received",
      output: { type: "policies", changes: [change] },
    });
    expect(listed.policies).toEqual([change]);
    const cleared = chatReducer(listed, {
      type: "received",
      output: { type: "policies", changes: [] },
    });
    expect(cleared.policies).toEqual([]);
  });
});
