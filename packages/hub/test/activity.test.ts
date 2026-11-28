import { describe, expect, test } from "bun:test";
import { ActivityLog } from "../src/activity.ts";

const batch = (startedAt: string, endedAt: string | null) => ({
  sessionId: "s-1",
  events: [],
  dropped: 0,
  turn: { startedAt, endedAt },
});
const T1 = "2026-11-28T10:00:00.000Z";
const T2 = "2026-11-28T10:05:00.000Z";

describe("turn marks", () => {
  test("a message to a settled session marks the next turn, not the last one", () => {
    const log = new ActivityLog();
    log.apply(batch(T1, T1));
    expect(log.mark("s-1", "terminal", "steer")).toBe(false);
    expect(log.snapshot("s-1").turn?.from).toBeNull();
    log.apply(batch(T2, null));
    expect(log.snapshot("s-1").turn?.from).toBe("terminal");
    log.apply(batch(T2, T2));
    expect(log.snapshot("s-1").turn).toEqual({ startedAt: T2, endedAt: T2, from: "terminal" });
  });

  test("a steer marks the running turn at once; a follow-up waits for the next", () => {
    const log = new ActivityLog();
    log.apply(batch(T1, null));
    expect(log.mark("s-1", "terminal", "followUp")).toBe(false);
    expect(log.snapshot("s-1").turn?.from).toBeNull();
    expect(log.mark("s-1", "terminal", "steer")).toBe(true);
    expect(log.snapshot("s-1").turn?.from).toBe("terminal");
    expect(log.mark("s-1", "terminal", undefined)).toBe(false);
    log.apply(batch(T2, null));
    expect(log.snapshot("s-1").turn?.from).toBe("terminal");
  });

  test("a turn no message of a terminal joined stays unmarked", () => {
    const log = new ActivityLog();
    log.apply(batch(T1, T1));
    log.apply(batch(T2, null));
    expect(log.snapshot("s-1").turn?.from).toBeNull();
  });
});
