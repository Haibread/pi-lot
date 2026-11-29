import { describe, expect, test } from "bun:test";
import { terminalConversation } from "../src/channels/terminal.ts";

describe("terminal channel", () => {
  test("the conversation and the budget stay in the web interface", () => {
    const sent: unknown[] = [];
    const conversation = terminalConversation("t", (output) => sent.push(output));
    conversation.send({ type: "reply", text: "hello" });
    conversation.send({ type: "notice", text: "dev-1 went offline." });
    expect(sent).toEqual([{ type: "notice", text: "dev-1 went offline." }]);
    expect(conversation.turnMark).toBe("terminal");
  });
});
