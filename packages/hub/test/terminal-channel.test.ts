import { describe, expect, test } from "bun:test";
import { terminalConversation } from "../src/channels/terminal.ts";

describe("terminal channel", () => {
  test("gets the hub's replies as plain text, its queue position and its notices", () => {
    const sent: unknown[] = [];
    const conversation = terminalConversation("t", (output) => sent.push(output));
    conversation.send({ type: "reply", text: "Pick one", choices: [{ label: "dev-1" }] });
    conversation.send({ type: "queued", position: 2 });
    conversation.send({ type: "notice", text: "dev-1 went offline." });
    expect(sent).toEqual([
      { type: "reply", text: "Pick one\n\n1. dev-1" },
      { type: "queued", position: 2 },
      { type: "notice", text: "dev-1 went offline." },
    ]);
    expect(conversation.turnMark).toBe("terminal");
  });
});
