import { describe, expect, test } from "bun:test";
import { chatReducer, initialChat } from "../src/chat.ts";

describe("chatReducer", () => {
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
