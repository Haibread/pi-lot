import { describe, expect, test } from "bun:test";
import { activityLines, eventLines, printable, sessionLines, turnLine } from "../src/render.ts";

const AT = "2026-11-28T10:00:00.000Z";

describe("terminal rendering", () => {
  test("shows a session's control characters as codes, so they cannot drive the terminal", () => {
    expect(printable("ok\u001b[2J\u0007\nnext\tcol\u009b")).toBe("ok\\x1b[2J\\x07\nnext  col\\x9b");
    expect(eventLines({ kind: "text", at: AT, text: "a\u001b]0;pwned\u0007" })).toEqual([
      "session:",
      "  │ a\\x1b]0;pwned\\x07",
    ]);
  });

  test("a tool call shows its mark, and its output quoted once it ends", () => {
    const call = { kind: "tool", id: "1", at: AT, tool: "bash", input: "ls", output: "" } as const;
    expect(eventLines({ ...call, status: "running" })).toEqual(["… bash ls"]);
    expect(eventLines({ ...call, status: "error", output: "no\nway" })).toEqual([
      "✗ bash ls",
      "  │ no",
      "  │ way",
    ]);
  });

  test("a turn a terminal message started says so, in the list too", () => {
    expect(turnLine({ startedAt: AT, endedAt: null, from: "terminal" })).toBe(
      "── turn started 10:00:00, from the terminal",
    );
    expect(turnLine({ startedAt: AT, endedAt: AT, from: null })).toBe("── turn ended 10:00:00");
    const session = {
      sessionId: "s-1",
      workstation: "dev-1",
      cwd: "/repo",
      label: "notes",
      status: "running",
      cost: 0,
      result: null,
      turn: { startedAt: AT, endedAt: null, from: "terminal" },
      context: null,
    } as const;
    expect(sessionLines([session])).toEqual([
      "s-1  running  dev-1  /repo  notes  (from the terminal)",
    ]);
    expect(sessionLines([])).toEqual(["No session."]);
  });

  test("prints a batch's events once, and the turn only when it changes", () => {
    const base = {
      sessionId: "s-1",
      events: [],
      earlier: 0,
      changes: null,
      context: null,
      turn: { startedAt: AT, endedAt: null, from: null },
    };
    const text = { kind: "text", at: AT, text: "hi" } as const;
    const first = activityLines(null, base, { reset: true, activity: base });
    expect(first).toEqual(["── turn started 10:00:00"]);
    const batch = { ...base, events: [text] };
    expect(activityLines(base, batch, { reset: false, activity: batch })).toEqual([
      "session:",
      "  │ hi",
    ]);
  });
});
