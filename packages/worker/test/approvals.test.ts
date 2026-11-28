import { afterEach, describe, expect, test } from "bun:test";
import { askGate } from "@pi-lot/extension";
import type { ApprovalRequest, WorkerEvent } from "@pi-lot/protocol";
import { Approvals } from "../src/approvals.ts";
import { DEV_DEFAULT_POLICY, type Policy, PUSH_PROTECTED_RULE } from "../src/policy.ts";

const RELAXED: Policy = {
  ...DEV_DEFAULT_POLICY,
  pushRule: { ...PUSH_PROTECTED_RULE, sensitive: false },
};
const PUSH = { toolName: "bash", input: { command: "git push origin main" } };

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) {
    await stop();
  }
});

function setup(policy: Policy = DEV_DEFAULT_POLICY) {
  const events: WorkerEvent[] = [];
  const waiters: Array<() => void> = [];
  const approvals = new Approvals({
    policy,
    currentBranch: async () => "pi-lot/s-1",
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
  return { approvals, events, gate, ask, nextRequest };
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
