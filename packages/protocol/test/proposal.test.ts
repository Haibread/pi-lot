import { describe, expect, test } from "bun:test";
import { ClientInput, Proposal, ProposalChange, TERMINAL_INPUTS } from "../src/index.ts";

const HASH = "a".repeat(64);

const proposal = {
  id: "0a1b2c",
  class: "click",
  summary: "Set the daily budget to 5.",
  file: "hub.yaml",
  diff: "-  daily: 3\n+  daily: 5",
  widens: [],
  policies: [],
  undoes: null,
  hash: HASH,
  createdAt: 0,
  change: { kind: "config", section: "budget", value: { daily: 5 } },
};

describe("proposals", () => {
  test("a proposal carries its change, its diff and its hash", () => {
    expect(Proposal.safeParse(proposal).success).toBe(true);
    expect(Proposal.safeParse({ ...proposal, hash: "abc" }).success).toBe(false);
    expect(Proposal.safeParse({ ...proposal, class: "auto" }).success).toBe(false);
  });

  test("a change is one of the kinds the hub knows", () => {
    expect(
      ProposalChange.safeParse({ kind: "config", section: "projects", value: [] }).success,
    ).toBe(false);
    expect(ProposalChange.safeParse({ kind: "shell", command: "rm -rf /" }).success).toBe(false);
    expect(
      ProposalChange.safeParse({ kind: "policy", scope: { kind: "base" }, value: null }).success,
    ).toBe(true);
  });

  test("the owner's click names the proposal and its hash", () => {
    expect(
      ClientInput.safeParse({ type: "proposal.apply", id: "0a1b2c", hash: HASH }).success,
    ).toBe(true);
    expect(ClientInput.safeParse({ type: "proposal.apply", id: "0a1b2c" }).success).toBe(false);
    expect(TERMINAL_INPUTS.has("proposal.apply")).toBe(true);
  });
});

describe("widening changes", () => {
  test("a terminal token is proposed by its name, one line of at most 64 characters", () => {
    expect(ProposalChange.safeParse({ kind: "terminal.create", name: " laptop " }).data).toEqual({
      kind: "terminal.create",
      name: "laptop",
    });
    expect(ProposalChange.safeParse({ kind: "terminal.create", name: "a\nb" }).success).toBe(false);
    expect(
      ProposalChange.safeParse({ kind: "terminal.create", name: "x".repeat(65) }).success,
    ).toBe(false);
  });

  test("a passkey is removed by its id", () => {
    expect(ProposalChange.safeParse({ kind: "passkey.remove", id: "Fq3k9a1c" }).success).toBe(true);
    expect(ProposalChange.safeParse({ kind: "passkey.remove", id: "" }).success).toBe(false);
  });
});
