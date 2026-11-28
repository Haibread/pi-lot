import { describe, expect, test } from "bun:test";
import type { ClientApproval } from "@pi-lot/protocol";
import { approvalChoices, type Capabilities, fitReply } from "../src/channel.ts";

const plain: Capabilities = {
  buttons: false,
  files: false,
  markdown: false,
  maxLength: 40,
  live: false,
};

describe("fitReply", () => {
  test("keeps what the conversation supports as it is", () => {
    const reply = {
      type: "reply" as const,
      text: "Pick one",
      choices: [{ label: "yes" }],
      files: [{ name: "a.txt", contentType: "text/plain", data: new Uint8Array([97]) }],
    };
    expect(fitReply(reply, { ...plain, buttons: true, files: true })).toEqual(reply);
  });

  test("turns choices into a numbered list and files into their names", () => {
    expect(
      fitReply(
        {
          type: "reply",
          text: "Pick",
          choices: [{ label: "yes" }, { label: "no" }],
          files: [{ name: "a.txt", contentType: "text/plain", data: new Uint8Array() }],
        },
        { ...plain, maxLength: 1000 },
      ),
    ).toEqual({ type: "reply", text: "Pick\n\n1. yes\n2. no\n\nNot shown on this channel: a.txt" });
  });

  test("cuts a long text to the limit, and attaches it whole when files are supported", () => {
    const text = "x".repeat(100);
    const cut = fitReply({ type: "reply", text }, plain);
    expect(cut.text).toHaveLength(40);
    expect(cut.text).toEndWith("… (cut)");
    expect(cut.files).toBeUndefined();

    const attached = fitReply({ type: "reply", text }, { ...plain, files: true, maxLength: 60 });
    expect(attached.text).toHaveLength(60);
    expect(attached.text).toEndWith("the full text is attached)");
    expect(attached.files?.map((file) => [file.name, new TextDecoder().decode(file.data)])).toEqual(
      [["reply.md", text]],
    );
  });
});

describe("approvalChoices", () => {
  test("offers deny first, then the scopes the rule allows", () => {
    const approval = { workstation: "dev-1", scopes: ["once", "always"] } as ClientApproval;
    expect(approvalChoices(approval)).toEqual([
      { label: "Deny", decision: "deny", scope: "once" },
      { label: "Run once on dev-1", decision: "approve", scope: "once" },
      { label: "Always allow on dev-1", decision: "approve", scope: "always" },
    ]);
  });
});
