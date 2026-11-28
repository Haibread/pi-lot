import { describe, expect, test } from "bun:test";
import {
  ACTIVITY_KEPT_EVENTS,
  applyActivity,
  ClientActivity,
  emptyActivity,
  mergeEvents,
  type StreamEvent,
} from "../src/activity.ts";
import { parseWorkerEvent } from "../src/channel.ts";
import { encodeEnvelope } from "../src/link.ts";

const at = "2026-11-28T10:00:00.000Z";
const tool = (id: string, status: "running" | "ok" = "running"): StreamEvent => ({
  kind: "tool",
  id,
  at,
  tool: "bash",
  input: "ls",
  status,
  output: "",
});
const text = (value: string): StreamEvent => ({ kind: "text", at, text: value });

describe("mergeEvents", () => {
  test("a tool call's end replaces its start where it stands", () => {
    const { events, overflow } = mergeEvents(
      [tool("c1"), text("thinking")],
      [tool("c1", "ok"), tool("c2")],
      10,
    );
    expect(events).toEqual([tool("c1", "ok"), text("thinking"), tool("c2")]);
    expect(overflow).toBe(0);
  });

  test("past the limit the oldest events go, and are counted", () => {
    const { events, overflow } = mergeEvents([text("a"), text("b")], [text("c")], 2);
    expect(events).toEqual([text("b"), text("c")]);
    expect(overflow).toBe(1);
  });
});

describe("applyActivity", () => {
  test("a reset or another session replaces what the page holds", () => {
    const held = { ...emptyActivity("s1"), events: [text("old")] };
    const fresh = { ...emptyActivity("s1"), events: [text("new")] };
    expect(applyActivity(held, { reset: true, activity: fresh })).toEqual(fresh);
    const other = { ...emptyActivity("s2"), events: [text("other")] };
    expect(applyActivity(held, { reset: false, activity: other })).toEqual(other);
  });

  test("a batch merges into the events and brings the latest of the rest", () => {
    const held = { ...emptyActivity("s1"), events: [tool("c1")] };
    const batch = {
      ...emptyActivity("s1"),
      events: [tool("c1", "ok")],
      earlier: 3,
      context: { tokens: 10, window: 100, percent: 10 },
    };
    expect(applyActivity(held, { reset: false, activity: batch })).toEqual({
      ...batch,
      events: [tool("c1", "ok")],
    });
  });

  test("keeps at most the hub's number of events", () => {
    const many = Array.from({ length: ACTIVITY_KEPT_EVENTS }, (_, i) => text(String(i)));
    const held = { ...emptyActivity("s1"), events: many };
    const next = applyActivity(held, {
      reset: false,
      activity: { ...emptyActivity("s1"), events: [text("last")] },
    });
    expect(next.events).toHaveLength(ACTIVITY_KEPT_EVENTS);
    expect(next.events.at(-1)).toEqual(text("last"));
  });
});

describe("the activity schemas", () => {
  test("refuse an event over its length limit", () => {
    const activity = { ...emptyActivity("s1"), events: [text("x".repeat(2001))] };
    expect(ClientActivity.safeParse(activity).success).toBe(false);
  });

  test("a worker's batch parses, and one with too many events does not", () => {
    const body = { sessionId: "s1", events: [tool("c1")], dropped: 0 };
    expect(parseWorkerEvent(encodeEnvelope("session.activity", body)).ok).toBe(true);
    const tooMany = { ...body, events: Array.from({ length: 101 }, (_, i) => tool(`c${i}`)) };
    expect(parseWorkerEvent(encodeEnvelope("session.activity", tooMany)).ok).toBe(false);
  });
});
