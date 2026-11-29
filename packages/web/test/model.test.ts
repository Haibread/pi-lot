import { describe, expect, test } from "bun:test";
import type { ClientSession, ClientWorkstation } from "@pi-lot/protocol";
import {
  duration,
  elapsedMs,
  firstLine,
  followed,
  lineTotals,
  money,
  sessionStatus,
  splitPath,
  tokenCount,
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
    expect(parseRoute(href("enrol", "83T5-9E1M"))).toEqual({ view: "enrol", id: "83T5-9E1M" });
  });

  test("anything else is the overview, the setup link included", () => {
    expect(parseRoute("")).toEqual({ view: "overview", id: null });
    expect(parseRoute("#setup=abc")).toEqual({ view: "overview", id: null });
    expect(parseRoute("#nowhere/x")).toEqual({ view: "overview", id: null });
  });
});

describe("statuses", () => {
  test("a failed or lost session is red, an ended one grey", () => {
    expect(sessionStatus(session("s-1", "lost")).tone).toBe("red");
    expect(sessionStatus(session("s-1", "exited"))).toMatchObject({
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
    };
    expect(workstationStatus({ ...base, status: "pending", online: false }).tone).toBe("amber");
    expect(workstationStatus({ ...base, status: "approved", online: false })).toMatchObject({
      glyph: "off",
      tone: null,
    });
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
