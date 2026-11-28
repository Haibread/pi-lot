import { afterEach, describe, expect, test } from "bun:test";
import { askGate } from "@pi-lot/extension";
import {
  type ApprovalRequest,
  DEFAULT_PROFILE,
  PUSH_RULE_DESCRIPTION,
  PUSH_RULE_ID,
  type WorkerEvent,
} from "@pi-lot/protocol";
import { Approvals, type ApprovalsOptions } from "../src/approvals.ts";
import { WorkerPolicy } from "../src/policy-state.ts";
import { type GrantStore, WorkerStore } from "../src/store.ts";

type Policy = ApprovalsOptions["policy"];
const DEV_DEFAULT_POLICY: Policy = new WorkerPolicy({ name: "dev-1" });
const RELAXED: Policy = new WorkerPolicy({
  name: "dev-1",
  initial: {
    base: { ...DEFAULT_PROFILE, push: { ...DEFAULT_PROFILE.push, sensitive: false } },
    directories: [],
  },
});
const PUSH = { toolName: "bash", input: { command: "git push origin main" } };

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) {
    await stop();
  }
});

const NOW = new Date("2026-11-28T10:00:00.000Z");

function setup(policy: Policy = DEV_DEFAULT_POLICY, grants?: GrantStore) {
  const events: WorkerEvent[] = [];
  const waiters: Array<() => void> = [];
  const approvals = new Approvals({
    policy,
    currentBranch: async () => "pi-lot/s-1",
    ...(grants ? { grants } : {}),
    now: () => NOW,
    emit: (event) => {
      events.push(event);
      for (const wake of waiters.splice(0)) {
        wake();
      }
    },
  });
  approvals.start();
  stops.push(() => approvals.stop());
  const gate = approvals.register("s-1", "/repo");
  const ask = (call = PUSH, signal?: AbortSignal) => askGate(gate, call, signal);
  const nextRequest = async (): Promise<ApprovalRequest> => {
    for (;;) {
      const found = events.findLast((event) => event.type === "approval.requested");
      if (found?.type === "approval.requested" && approvals.pending().length > 0) {
        return found.body;
      }
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  const lastGrants = () =>
    events.findLast((event) => event.type === "approval.grants")?.body as
      | { grants: unknown[] }
      | undefined;
  return { approvals, events, gate, ask, nextRequest, lastGrants };
}

function memoryStore(): WorkerStore {
  const store = new WorkerStore(":memory:");
  stops.push(async () => store.close());
  return store;
}

describe("Approvals", () => {
  test("lets a call through that no rule matches, without asking", async () => {
    const { ask, events } = setup();
    expect(await ask({ toolName: "bash", input: { command: "bun test" } })).toEqual({
      decision: "allow",
    });
    expect(events).toEqual([]);
  });

  test("refuses a caller without the session's token", async () => {
    const { gate } = setup();
    const decision = await askGate({ url: gate.url, token: "forged" }, PUSH, undefined);
    expect(decision).toEqual({
      decision: "block",
      reason: "pi-lot: the approvals endpoint answered 401.",
    });
  });

  test("blocks when no endpoint is configured or reachable", async () => {
    expect(await askGate({ url: undefined, token: undefined }, PUSH, undefined)).toMatchObject({
      decision: "block",
    });
    expect(await askGate({ url: "http://127.0.0.1:9", token: "x" }, PUSH, undefined)).toMatchObject(
      { decision: "block", reason: "pi-lot: the approvals endpoint is unreachable." },
    );
  });

  test("ignores an answer whose command hash does not match, then applies the right one", async () => {
    const { approvals, ask, nextRequest } = setup();
    const decision = ask();
    const request = await nextRequest();
    expect(request.requestId).toMatch(/^apr-[0-9a-f]{16}$/);
    approvals.answer({
      requestId: request.requestId,
      commandHash: "0".repeat(64),
      decision: "approve",
      scope: "once",
    });
    expect(approvals.pending()).toHaveLength(1);
    approvals.answer({
      requestId: request.requestId,
      commandHash: request.commandHash,
      decision: "approve",
      scope: "once",
    });
    expect(await decision).toEqual({ decision: "allow" });
  });

  test("a sensitive rule only accepts once", async () => {
    const { approvals, ask, nextRequest } = setup();
    const decision = ask();
    const request = await nextRequest();
    expect(request.scopes).toEqual(["once"]);
    approvals.answer({ ...request, decision: "approve", scope: "always" });
    expect(approvals.pending()).toHaveLength(1);
    approvals.answer({ ...request, decision: "deny", scope: "once" });
    expect(await decision).toEqual({ decision: "block", reason: "The user denied this command." });
  });

  test("an answer applies once: a second push asks again", async () => {
    const { approvals, ask, nextRequest } = setup();
    const first = ask();
    approvals.answer({ ...(await nextRequest()), decision: "approve", scope: "once" });
    expect(await first).toEqual({ decision: "allow" });
    const second = ask();
    const request = await nextRequest();
    expect(approvals.pending()).toHaveLength(1);
    approvals.answer({ ...request, decision: "deny", scope: "once" });
    expect((await second).decision).toBe("block");
  });

  test("approving for the session lets the same rule through for that session", async () => {
    const { approvals, ask, nextRequest } = setup(RELAXED);
    const first = ask();
    const request = await nextRequest();
    expect(request.scopes).toEqual(["once", "session", "always"]);
    approvals.answer({ ...request, decision: "approve", scope: "session" });
    expect(await first).toEqual({ decision: "allow" });
    expect(await ask()).toEqual({ decision: "allow" });
    const other = approvals.register("s-2", "/repo");
    const otherDecision = askGate(other, PUSH, undefined);
    const otherRequest = await nextRequest();
    expect(otherRequest.sessionId).toBe("s-2");
    approvals.answer({ ...otherRequest, decision: "deny", scope: "once" });
    expect((await otherDecision).decision).toBe("block");
  });

  test("a caller that gives up cancels its request", async () => {
    const { approvals, ask, nextRequest, events } = setup();
    const controller = new AbortController();
    const decision = ask(PUSH, controller.signal);
    await nextRequest();
    controller.abort();
    expect((await decision).decision).toBe("block");
    for (let i = 0; i < 50 && approvals.pending().length > 0; i++) {
      await Bun.sleep(10);
    }
    expect(approvals.pending()).toEqual([]);
    expect(events.at(-1)).toMatchObject({
      type: "approval.resolved",
      body: { outcome: "cancelled" },
    });
  });

  test("unregistering a session interrupts its pending request", async () => {
    const { approvals, ask, nextRequest } = setup();
    const decision = ask();
    await nextRequest();
    approvals.unregister("s-1");
    expect(await decision).toEqual({
      decision: "block",
      reason: "The approval request was interrupted before the user answered.",
    });
  });
});

describe("grants", () => {
  const ALWAYS = {
    rule: { id: PUSH_RULE_ID, description: PUSH_RULE_DESCRIPTION },
    sessionId: null,
    grantedAt: NOW.toISOString(),
  };

  test("an always grant is stored, reported, and still holds after a restart", async () => {
    const store = memoryStore();
    const first = setup(RELAXED, store);
    const decision = first.ask();
    first.approvals.answer({
      ...(await first.nextRequest()),
      decision: "approve",
      scope: "always",
    });
    expect(await decision).toEqual({ decision: "allow" });
    expect(first.approvals.grants()).toEqual([ALWAYS]);
    expect(first.lastGrants()).toEqual({ grants: [ALWAYS] });
    expect(store.grants()).toEqual([
      { ruleId: ALWAYS.rule.id, description: ALWAYS.rule.description, grantedAt: ALWAYS.grantedAt },
    ]);

    const restarted = setup(RELAXED, store);
    expect(restarted.approvals.grants()).toEqual([ALWAYS]);
    expect(await restarted.ask()).toEqual({ decision: "allow" });
    expect(restarted.events).toEqual([]);
  });

  test("revoking an always grant applies at once and is forgotten by the store", async () => {
    const store = memoryStore();
    store.addGrant({
      ruleId: ALWAYS.rule.id,
      description: ALWAYS.rule.description,
      grantedAt: ALWAYS.grantedAt,
    });
    const { approvals, ask, nextRequest, lastGrants } = setup(RELAXED, store);
    approvals.revoke({ ruleId: ALWAYS.rule.id, sessionId: null });
    expect(approvals.grants()).toEqual([]);
    expect(store.grants()).toEqual([]);
    expect(lastGrants()).toEqual({ grants: [] });
    const decision = ask();
    approvals.answer({ ...(await nextRequest()), decision: "deny", scope: "once" });
    expect((await decision).decision).toBe("block");
  });

  test("a stored grant does not cover a rule that has become sensitive", async () => {
    const store = memoryStore();
    store.addGrant({
      ruleId: ALWAYS.rule.id,
      description: ALWAYS.rule.description,
      grantedAt: ALWAYS.grantedAt,
    });
    const { approvals, ask, nextRequest } = setup(DEV_DEFAULT_POLICY, store);
    const decision = ask();
    approvals.answer({ ...(await nextRequest()), decision: "deny", scope: "once" });
    expect((await decision).decision).toBe("block");
  });

  test("a session grant is listed with its session, revocable, and ends with it", async () => {
    const store = memoryStore();
    const { approvals, ask, nextRequest, lastGrants } = setup(RELAXED, store);
    const first = ask();
    approvals.answer({ ...(await nextRequest()), decision: "approve", scope: "session" });
    await first;
    const session = { ...ALWAYS, sessionId: "s-1" };
    expect(lastGrants()).toEqual({ grants: [session] });
    expect(store.grants()).toEqual([]);

    approvals.revoke({ ruleId: ALWAYS.rule.id, sessionId: "s-1" });
    expect(lastGrants()).toEqual({ grants: [] });
    const asked = ask();
    approvals.answer({ ...(await nextRequest()), decision: "approve", scope: "session" });
    await asked;
    expect(approvals.grants()).toEqual([session]);

    approvals.unregister("s-1");
    expect(approvals.grants()).toEqual([]);
    expect(lastGrants()).toEqual({ grants: [] });
  });

  test("revoking a grant the workstation does not hold reports what it holds", () => {
    const { approvals, lastGrants } = setup(RELAXED);
    approvals.revoke({ ruleId: "nothing", sessionId: null });
    expect(lastGrants()).toEqual({ grants: [] });
  });
});

describe("policy changes", () => {
  const DOCKER = { id: "docker", command: "docker", description: "run docker", sensitive: false };
  const DOCKER_CALL = { toolName: "bash", input: { command: "docker ps" } };

  test("a grant ends when its rule's definition changes, and holds otherwise", async () => {
    const store = memoryStore();
    const policy = new WorkerPolicy({
      name: "dev-1",
      initial: { base: { ...DEFAULT_PROFILE, rules: [DOCKER] }, directories: [] },
    });
    const { approvals, ask, nextRequest, lastGrants } = setup(policy, store);
    const first = ask(DOCKER_CALL);
    approvals.answer({ ...(await nextRequest()), decision: "approve", scope: "always" });
    await first;

    const described = policy.update({
      policy: {
        base: { ...DEFAULT_PROFILE, rules: [{ ...DOCKER, description: "docker" }] },
        directories: [],
      },
      version: "v2",
      approval: null,
    });
    if (!described.applied) throw new Error("refused");
    approvals.policyChanged(described.previous, described.current);
    expect(approvals.grants().map((g) => g.rule.id)).toEqual(["docker"]);

    const widened = policy.update({
      policy: {
        base: { ...DEFAULT_PROFILE, rules: [{ ...DOCKER, command: "docker", sensitive: true }] },
        directories: [],
      },
      version: "v3",
      approval: null,
    });
    if (!widened.applied) throw new Error("refused");
    approvals.policyChanged(widened.previous, widened.current);
    expect(approvals.grants()).toEqual([]);
    expect(store.grants()).toEqual([]);
    expect(lastGrants()).toEqual({ grants: [] });
  });

  test("a session's calls are judged by the profile of the directory it was asked for", async () => {
    const policy = new WorkerPolicy({
      name: "dev-1",
      initial: {
        base: DEFAULT_PROFILE,
        directories: [{ path: "/repo/infra", profile: { ...DEFAULT_PROFILE, rules: [DOCKER] } }],
      },
    });
    const { approvals } = setup(policy);
    const infra = approvals.register("s-2", "/worktrees/s-2", "/repo/infra");
    const web = approvals.register("s-3", "/worktrees/s-3", "/repo/web");
    expect(await askGate(web, DOCKER_CALL, undefined)).toEqual({ decision: "allow" });
    const asked = askGate(infra, DOCKER_CALL, undefined);
    let request = approvals.pending().find((r) => r.sessionId === "s-2");
    while (request === undefined) {
      await Bun.sleep(5);
      request = approvals.pending().find((r) => r.sessionId === "s-2");
    }
    expect(request?.rule.id).toBe("docker");
    approvals.answer({ ...(request as ApprovalRequest), decision: "deny", scope: "once" });
    expect((await asked).decision).toBe("block");
  });

  test("a request open when its rule becomes sensitive is asked again, offering Once only", async () => {
    const store = memoryStore();
    const policy = new WorkerPolicy({
      name: "dev-1",
      initial: { base: { ...DEFAULT_PROFILE, rules: [DOCKER] }, directories: [] },
    });
    const { approvals, ask, events } = setup(policy, store);
    const decision = ask(DOCKER_CALL);
    const requests = () => events.flatMap((e) => (e.type === "approval.requested" ? [e.body] : []));
    while (requests().length === 0) {
      await Bun.sleep(5);
    }
    const first = requests()[0] as ApprovalRequest;
    expect(first.scopes).toEqual(["once", "session", "always"]);

    const hardened = policy.update({
      policy: {
        base: { ...DEFAULT_PROFILE, rules: [{ ...DOCKER, sensitive: true }] },
        directories: [],
      },
      version: "v2",
      approval: null,
    });
    if (!hardened.applied) throw new Error("refused");
    approvals.policyChanged(hardened.previous, hardened.current);
    while (requests().length < 2) {
      await Bun.sleep(5);
    }
    expect(events).toContainEqual({
      type: "approval.resolved",
      body: { requestId: first.requestId, sessionId: "s-1", outcome: "superseded" },
    });
    approvals.answer({ ...first, decision: "approve", scope: "always" });
    const second = requests()[1] as ApprovalRequest;
    expect(second.scopes).toEqual(["once"]);
    approvals.answer({ ...second, decision: "approve", scope: "always" });
    expect(approvals.pending()).toHaveLength(1);
    approvals.answer({ ...second, decision: "approve", scope: "once" });
    expect(await decision).toEqual({ decision: "allow" });
    expect(approvals.grants()).toEqual([]);
    expect(store.grants()).toEqual([]);
  });
});
