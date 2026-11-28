import { describe, expect, test } from "bun:test";
import type {
  ApprovalGrant,
  ClientApproval,
  ClientSession,
  ClientWaiting,
  ClientWorkstation,
} from "@pi-lot/protocol";
import {
  duration,
  elapsedMs,
  firstLine,
  followed,
  grantKey,
  grantRows,
  grantScope,
  lineTotals,
  money,
  overBudget,
  quietHoursWords,
  sessionStatus,
  spendAgainstBudget,
  splitPath,
  tokenCount,
  waitingStatus,
  waitingTitle,
  workstationStatus,
} from "../src/model.ts";
import { href, parseRoute } from "../src/route.ts";

const session = (sessionId: string, status: ClientSession["status"]): ClientSession => ({
  sessionId,
  workstation: "dev-1",
  cwd: "/repo",
  label: null,
  status,
  cost: 0,
  result: null,
  turn: null,
  context: null,
});

describe("elapsed time", () => {
  const started = "2026-11-28T10:00:00.000Z";
  const now = Date.parse(started) + 90_000;
  test("a turn that ended, one that runs, none", () => {
    expect(elapsedMs({ startedAt: started, endedAt: "2026-11-28T10:00:30.000Z" }, true, now)).toBe(
      30_000,
    );
    expect(elapsedMs({ startedAt: started, endedAt: null }, true, now)).toBe(90_000);
    expect(elapsedMs({ startedAt: started, endedAt: null }, false, now)).toBeNull();
    expect(elapsedMs(null, true, now)).toBeNull();
  });
});

describe("routes", () => {
  test("a view and its optional id", () => {
    expect(parseRoute("#live/s-1")).toEqual({ view: "live", id: "s-1" });
    expect(parseRoute("#workstations")).toEqual({ view: "workstations", id: null });
    expect(parseRoute("#policy/laptop")).toEqual({ view: "policy", id: "laptop" });
    expect(parseRoute(href("enrol", "83T5-9E1M"))).toEqual({ view: "enrol", id: "83T5-9E1M" });
  });

  test("anything else is the overview, the setup link included", () => {
    expect(parseRoute("")).toEqual({ view: "overview", id: null });
    expect(parseRoute("#setup=abc")).toEqual({ view: "overview", id: null });
    expect(parseRoute("#nowhere/x")).toEqual({ view: "overview", id: null });
  });
});

describe("statuses", () => {
  test("a session waiting for an approval needs you, whatever Pi reports", () => {
    const approval = { sessionId: "s-1" } as ClientApproval;
    expect(sessionStatus(session("s-1", "running"), [approval])).toMatchObject({
      glyph: "approval",
      word: "Needs approval",
      tone: "amber",
    });
    expect(sessionStatus(session("s-2", "running"), [approval]).word).toBe("Running");
  });

  test("a failed or lost session is red, an ended one grey", () => {
    expect(sessionStatus(session("s-1", "lost"), []).tone).toBe("red");
    expect(sessionStatus(session("s-1", "exited"), [])).toMatchObject({
      glyph: "exit",
      tone: null,
    });
  });

  test("a pending workstation is amber, an offline one grey", () => {
    const base = {
      publicKey: "k",
      name: "w",
      code: "C",
      role: null,
      piVersion: null,
      piMismatch: false,
      outbound: null,
      inbound: null,
      grants: [],
    };
    expect(workstationStatus({ ...base, status: "pending", online: false }).tone).toBe("amber");
    expect(workstationStatus({ ...base, status: "approved", online: false })).toMatchObject({
      glyph: "off",
      tone: null,
    });
  });
});

describe("waiting requests", () => {
  const request: ClientWaiting = {
    id: "w-1",
    workstations: ["dev-1"],
    project: "app",
    cwd: null,
    label: null,
    prompt: "\nrun the benchmarks\nand report",
    createdAt: 0,
    expiresAt: 1,
    held: null,
  };

  test("a held request is amber, a waiting one is not", () => {
    expect(waitingStatus(request)).toMatchObject({ word: "Waiting", tone: null });
    expect(waitingStatus({ ...request, held: "the limit is 1" })).toMatchObject({
      word: "Held",
      tone: "amber",
    });
  });

  test("a request reads as its label, else the first line of its prompt", () => {
    expect(waitingTitle(request)).toBe("run the benchmarks");
    expect(waitingTitle({ ...request, label: "bench" })).toBe("bench");
  });
});

describe("Live", () => {
  test("follows the session asked for, else the first running, else the first active", () => {
    const sessions = [session("s-1", "exited"), session("s-2", "idle"), session("s-3", "running")];
    expect(followed(sessions, "s-1")?.sessionId).toBe("s-1");
    expect(followed(sessions, null)?.sessionId).toBe("s-3");
    expect(followed(sessions.slice(0, 2), null)?.sessionId).toBe("s-2");
    expect(followed([session("s-1", "exited")], null)).toBeUndefined();
  });
});

test("formats money and the first line of a result", () => {
  expect(money(0.5)).toBe("$0.50");
  expect(firstLine("\n  Done: 3 files\nmore")).toBe("Done: 3 files");
});

describe("budget words", () => {
  const budget = {
    spent: 3.2,
    daily: 20,
    quietHours: { on: true, from: "22:00", to: "07:00" },
    timezone: "Europe/Paris",
  };

  test("spend shows against the budget, and is plain without one", () => {
    expect(spendAgainstBudget(budget, [])).toBe("$3.20 / $20.00");
    expect(spendAgainstBudget({ ...budget, daily: null }, [])).toBe("$3.20");
    expect(spendAgainstBudget(null, [])).toBe("$0.00");
  });

  test("a spend that reaches the budget is over it", () => {
    expect(overBudget(budget)).toBe(false);
    expect(overBudget({ ...budget, spent: 20 })).toBe(true);
    expect(overBudget({ ...budget, daily: null, spent: 99 })).toBe(false);
    expect(overBudget(null)).toBe(false);
  });

  test("quiet hours read on or off", () => {
    expect(quietHoursWords(budget)).toBe("On until 07:00");
    expect(
      quietHoursWords({ ...budget, quietHours: { on: false, from: "22:00", to: "07:00" } }),
    ).toBe("Off, 22:00 to 07:00");
    expect(quietHoursWords({ ...budget, quietHours: null })).toBe("None");
  });
});

describe("activity words", () => {
  test("durations in seconds, minutes, then hours", () => {
    expect(duration(42_400)).toBe("42 s");
    expect(duration(11 * 60_000 + 5_000)).toBe("11 min");
    expect(duration(65 * 60_000)).toBe("1 h 5 min");
    expect(duration(-5)).toBe("0 s");
  });

  test("a context window in tokens", () => {
    expect(tokenCount(1_000_000)).toBe("1M");
    expect(tokenCount(200_000)).toBe("200k");
    expect(tokenCount(950)).toBe("950");
  });

  test("a changed file's name apart from its directory, and the line totals", () => {
    expect(splitPath("packages/hub/src/registry.ts")).toEqual(["registry.ts", "packages/hub/src/"]);
    expect(splitPath("README.md")).toEqual(["README.md", ""]);
    expect(
      lineTotals({
        files: [
          { path: "a", added: 3, removed: 1 },
          { path: "b.bin", added: null, removed: null },
        ],
        total: 2,
      }),
    ).toEqual({ added: 3, removed: 1 });
  });
});

describe("grants", () => {
  const grant = (id: string, sessionId: string | null, grantedAt: string): ApprovalGrant => ({
    rule: { id, description: id },
    sessionId,
    grantedAt,
  });
  const workstation = (
    name: string,
    status: ClientWorkstation["status"],
    grants: ApprovalGrant[],
  ): ClientWorkstation => ({
    publicKey: `key-${name}`,
    name,
    code: "C",
    role: null,
    status,
    online: true,
    piVersion: null,
    piMismatch: false,
    outbound: null,
    inbound: null,
    grants,
  });

  test("lists enrolled workstations' grants by workstation, then oldest first", () => {
    const rows = grantRows([
      workstation("tower", "approved", [grant("a", null, "2026-11-02T00:00:00Z")]),
      workstation("laptop", "approved", [
        grant("b", "s-1", "2026-11-28T00:00:00Z"),
        grant("c", null, "2026-11-21T00:00:00Z"),
      ]),
      workstation("new", "pending", [grant("d", null, "2026-11-01T00:00:00Z")]),
    ]);
    expect(rows.map(({ workstation, grant }) => `${workstation.name}/${grant.rule.id}`)).toEqual([
      "laptop/c",
      "laptop/b",
      "tower/a",
    ]);
    expect(new Set(rows.map(grantKey)).size).toBe(3);
  });

  test("names the scope", () => {
    expect(grantScope(grant("a", null, "2026-11-02T00:00:00Z"))).toBe("Always");
    expect(grantScope(grant("a", "s-1", "2026-11-02T00:00:00Z"))).toBe("Session s-1");
  });
});
