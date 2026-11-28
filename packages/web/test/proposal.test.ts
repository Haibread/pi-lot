import { describe, expect, test } from "bun:test";
import type { Proposal } from "@pi-lot/protocol";
import { chatReducer, initialChat } from "../src/chat.ts";
import { diffLines, proposalMeta } from "../src/proposal.tsx";

const proposal: Proposal = {
  id: "3f9a01",
  class: "passkey",
  summary: "Change the recipient of the encrypted backup.",
  file: "hub.yaml",
  diff: "--- hub.yaml\n+++ hub.yaml\n@@ -3,3 +3,3 @@\n   backup:\n-    recipient: age1old\n+    recipient: age1new",
  widens: ["Another key can read the hub's backups."],
  policies: [],
  undoes: null,
  hash: "9".repeat(64),
  createdAt: 0,
  change: { kind: "config", section: "backup", value: { recipient: "age1new" } },
};

describe("proposals", () => {
  test("the diff shows what is removed and added, without the file headers", () => {
    expect(diffLines(proposal.diff)).toEqual([
      { kind: "ctx", text: "@@ -3,3 +3,3 @@" },
      { kind: "ctx", text: "   backup:" },
      { kind: "del", text: "−    recipient: age1old" },
      { kind: "add", text: "+    recipient: age1new" },
    ]);
  });

  test("a proposal that widens says it needs the passkey", () => {
    expect(proposalMeta(proposal)).toBe("hub.yaml · needs your passkey");
    expect(proposalMeta({ ...proposal, class: "click", file: null })).toBe("no file");
  });

  test("a resolved proposal leaves the pending list with its outcome", () => {
    const pending = chatReducer(initialChat, {
      type: "received",
      output: { type: "proposals", proposals: [proposal] },
    });
    const resolved = chatReducer(pending, {
      type: "received",
      output: { type: "proposal.resolved", id: proposal.id, outcome: "applied" },
    });
    expect(resolved.proposals).toEqual([]);
    expect(resolved.resolvedProposals).toEqual([{ proposal, outcome: "applied" }]);
    expect(
      chatReducer(resolved, {
        type: "received",
        output: { type: "proposal.resolved", id: "000000", outcome: "stale" },
      }),
    ).toBe(resolved);
  });
});
