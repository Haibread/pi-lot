import { describe, expect, test } from "bun:test";
import {
  Outbox,
  PROTOCOL_VERSION,
  parseHubCommand,
  parseWorkerEvent,
  truncateExcerpt,
} from "../src/index.ts";

describe("channel", () => {
  test("a command encoded by an outbox parses back with its id and sequence", () => {
    const outbox = new Outbox();
    outbox.encode({ type: "session.send", body: { sessionId: "s1", text: "first" } });
    const raw = outbox.encode(
      { type: "session.create", body: { sessionId: "s2", cwd: "/repo", prompt: "hi" } },
      "cmd-7",
    );
    expect(parseHubCommand(raw)).toEqual({
      ok: true,
      id: "cmd-7",
      seq: 1,
      message: { type: "session.create", body: { sessionId: "s2", cwd: "/repo", prompt: "hi" } },
    });
  });

  test("an event is not accepted as a command", () => {
    const raw = new Outbox().encode({
      type: "session.finished",
      body: { sessionId: "s1", excerpt: "done" },
    });
    expect(parseHubCommand(raw)).toEqual({
      ok: false,
      error: "unknown message type session.finished",
    });
    expect(parseWorkerEvent(raw).ok).toBe(true);
  });

  test("rejects malformed JSON", () => {
    expect(parseWorkerEvent("{")).toEqual({ ok: false, error: "not valid JSON" });
  });

  test("rejects another protocol version", () => {
    const raw = JSON.stringify({ v: PROTOCOL_VERSION + 1, id: "x", seq: 0, type: "worker.hello" });
    expect(parseWorkerEvent(raw).ok).toBe(false);
  });

  test("rejects a body that does not match its type", () => {
    const raw = JSON.stringify({
      v: PROTOCOL_VERSION,
      id: "x",
      seq: 0,
      type: "session.send",
      body: { sessionId: "s1" },
    });
    const parsed = parseHubCommand(raw);
    expect(parsed.ok).toBe(false);
  });
});

describe("truncateExcerpt", () => {
  test("keeps a short text whole", () => {
    expect(truncateExcerpt("short", 10)).toBe("short");
  });

  test("cuts a long text to the limit, ellipsis included", () => {
    const cut = truncateExcerpt("x".repeat(50), 10);
    expect(cut).toHaveLength(10);
    expect(cut.endsWith("…")).toBe(true);
  });
});
