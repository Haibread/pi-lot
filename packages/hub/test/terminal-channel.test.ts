import { describe, expect, test } from "bun:test";
import type { ClientApproval } from "@pi-lot/protocol";
import { terminalConversation, toTerminalOutput } from "../src/channels/terminal.ts";

const approval: ClientApproval = {
  requestId: "r-1",
  sessionId: "s-1",
  workstation: "dev-1",
  tool: "bash",
  command: "git push origin main",
  cwd: "/repo",
  rule: { id: "protected-push", description: "push to a protected branch" },
  sensitive: false,
  scopes: ["once"],
  commandHash: "0".repeat(64),
  requestedAt: "2026-11-28T10:00:00.000Z",
};

describe("terminal channel", () => {
  test("an approval becomes a pointer to where it is answered, without its command", () => {
    const shown = toTerminalOutput({ type: "approval", approval });
    expect(shown).toEqual({
      type: "notice",
      text: "Approval r-1 waits for s-1 on dev-1 (push to a protected branch): answer it in the web interface or on Discord.",
    });
    expect(JSON.stringify(shown)).not.toContain("git push");
  });

  test("the conversation, the budget and approval outcomes stay in the web interface", () => {
    const sent: unknown[] = [];
    const conversation = terminalConversation("t", (output) => sent.push(output));
    conversation.send({ type: "history", entries: [] });
    conversation.send({ type: "reply", text: "hello" });
    conversation.send({ type: "approval.resolved", requestId: "r-1", outcome: "approved" });
    conversation.send({ type: "notice", text: "dev-1 went offline." });
    expect(sent).toEqual([{ type: "notice", text: "dev-1 went offline." }]);
    expect(conversation.turnMark).toBe("terminal");
  });
});
