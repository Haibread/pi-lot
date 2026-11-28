import { z } from "zod";
import { ClientActivity, ClientTurn, ContextUse } from "./activity.ts";
import {
  ApprovalAnswer,
  ApprovalGrant,
  ApprovalOutcome,
  ApprovalRequest,
  ApprovalRevoke,
  Delivery,
} from "./messages.ts";
import { PolicyApproval, PolicyChange } from "./policy.ts";
import { Proposal, ProposalAnswer, ProposalId, ProposalOutcome } from "./proposal.ts";

export const FEEDBACK_COMMENT_MAX = 1000;

export const ClientInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message"), text: z.string().min(1) }),
  ApprovalAnswer.extend({ type: z.literal("approval.answer") }),
  ApprovalRevoke.extend({ type: z.literal("approval.revoke"), publicKey: z.string().min(1) }),
  z.object({
    type: z.literal("workstation.decide"),
    publicKey: z.string().min(1),
    decision: z.enum(["approve", "reject", "revoke"]),
  }),
  z.object({
    type: z.literal("session.send"),
    sessionId: z.string().min(1),
    text: z.string().min(1),
    delivery: Delivery,
  }),
  z.object({ type: z.literal("session.abort"), sessionId: z.string().min(1) }),
  // A verdict on the hub reply `id`; a null rating withdraws it.
  z.object({
    type: z.literal("feedback"),
    id: z.number().int().positive(),
    rating: z.enum(["up", "down"]).nullable(),
    comment: z.string().max(FEEDBACK_COMMENT_MAX).optional(),
  }),
  // The owner's click on the loosening they saw, by the hashes of the policies it goes from
  // and to; the browser confirms with a passkey first.
  PolicyApproval.extend({ type: z.literal("policy.approve") }),
  // The owner's click on a proposed change, by the hash of the diff they saw.
  ProposalAnswer.extend({ type: z.literal("proposal.apply") }),
  // The session the page shows, whose activity the hub then relays to it; null for none.
  z.object({ type: z.literal("session.follow"), sessionId: z.string().min(1).nullable() }),
  z.object({ type: z.literal("waiting.cancel"), id: z.string().min(1) }),
]);
export type ClientInput = z.infer<typeof ClientInput>;

export const ClientApproval = ApprovalRequest.extend({ workstation: z.string().min(1) });
export type ClientApproval = z.infer<typeof ClientApproval>;

export const ClientWorkstation = z.object({
  publicKey: z.string().min(1),
  name: z.string().min(1),
  code: z.string().min(1),
  role: z.enum(["dev"]).nullable(),
  status: z.enum(["pending", "approved", "revoked"]),
  online: z.boolean(),
  piVersion: z.string().min(1).nullable(),
  piMismatch: z.boolean(),
  // Messages waiting for the workstation to acknowledge them (hub to workstation), and messages
  // waiting at the workstation for the hub (workstation to hub). Null when not known.
  outbound: z.number().int().nonnegative().nullable(),
  inbound: z.number().int().nonnegative().nullable(),
  // As the workstation last reported them; empty until it first connects.
  grants: z.array(ApprovalGrant),
});
export type ClientWorkstation = z.infer<typeof ClientWorkstation>;

// A change to a workstation's policy that loosens it and waits for the owner: `loosens` waits,
// `hardened` lists what the same change already applied.
export const ClientPolicyChange = z.object({
  workstation: z.string().min(1),
  version: z.string().min(1).nullable(),
  from: z.string().regex(/^[0-9a-f]{64}$/),
  to: z.string().regex(/^[0-9a-f]{64}$/),
  loosens: z.array(PolicyChange).min(1),
  hardened: z.array(PolicyChange),
});
export type ClientPolicyChange = z.infer<typeof ClientPolicyChange>;

export const ClientSessionStatus = z.enum([
  "starting",
  "running",
  "idle",
  "exited",
  "failed",
  "interrupted",
  "lost",
]);
export type ClientSessionStatus = z.infer<typeof ClientSessionStatus>;

export const ClientSession = z.object({
  sessionId: z.string().min(1),
  workstation: z.string().min(1),
  cwd: z.string().min(1),
  label: z.string().min(1).nullable(),
  status: ClientSessionStatus,
  cost: z.number().nonnegative(),
  result: z.string().nullable(),
  turn: ClientTurn.nullable(),
  context: ContextUse.nullable(),
});
export type ClientSession = z.infer<typeof ClientSession>;

export const ClientBudget = z.object({
  spent: z.number().nonnegative(),
  daily: z.number().positive().nullable(),
  quietHours: z.object({ on: z.boolean(), from: z.string(), to: z.string() }).nullable(),
  timezone: z.string().nullable(),
});
export type ClientBudget = z.infer<typeof ClientBudget>;
// A request the hub holds until one of its workstations is back online. Times in milliseconds.
export const ClientWaiting = z.object({
  id: z.string().min(1),
  // Any of these, the first online one first.
  workstations: z.array(z.string().min(1)).min(1),
  project: z.string().min(1).nullable(),
  cwd: z.string().min(1).nullable(),
  label: z.string().min(1).nullable(),
  prompt: z.string(),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  // Why it did not start although a workstation is back: a session limit or the budget.
  held: z.string().nullable(),
});
export type ClientWaiting = z.infer<typeof ClientWaiting>;

// The owner's verdict on one of the hub's replies.
export const Feedback = z.object({
  rating: z.enum(["up", "down"]),
  comment: z.string().nullable(),
});
export type Feedback = z.infer<typeof Feedback>;

export const HistoryEntry = z.object({
  // Set on what the hub stored, which is what a reply's feedback refers to.
  id: z.number().int().positive().optional(),
  feedback: Feedback.nullable().optional(),
  at: z.number().int().nonnegative(),
  kind: z.enum(["user", "reply", "notice"]),
  channel: z.string().min(1).nullable(),
  text: z.string(),
});
export type HistoryEntry = z.infer<typeof HistoryEntry>;

export const ClientOutput = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("reply"),
    text: z.string(),
    id: z.number().int().positive().optional(),
  }),
  z.object({ type: z.literal("notice"), text: z.string() }),
  z.object({ type: z.literal("queued"), position: z.number().int().positive() }),
  z.object({ type: z.literal("error"), text: z.string() }),
  z.object({ type: z.literal("approval"), approval: ClientApproval }),
  z.object({ type: z.literal("workstations"), workstations: z.array(ClientWorkstation) }),
  z.object({ type: z.literal("sessions"), sessions: z.array(ClientSession) }),
  z.object({ type: z.literal("budget"), budget: ClientBudget }),
  z.object({ type: z.literal("history"), entries: z.array(HistoryEntry) }),
  z.object({ type: z.literal("policies"), changes: z.array(ClientPolicyChange) }),
  z.object({ type: z.literal("waiting"), requests: z.array(ClientWaiting) }),
  // Every proposal waiting for the owner, after each change.
  z.object({ type: z.literal("proposals"), proposals: z.array(Proposal) }),
  z.object({ type: z.literal("proposal.resolved"), id: ProposalId, outcome: ProposalOutcome }),
  // Sent once, to the browser that applied the proposal that creates the token.
  z.object({
    type: z.literal("terminal.created"),
    proposal: ProposalId,
    name: z.string(),
    token: z.string(),
  }),
  // `reset` replaces what the page holds; otherwise `events` is a batch to merge.
  z.object({ type: z.literal("activity"), reset: z.boolean(), activity: ClientActivity }),
  z.object({
    type: z.literal("approval.resolved"),
    requestId: z.string().min(1),
    outcome: ApprovalOutcome,
  }),
]);
export type ClientOutput = z.infer<typeof ClientOutput>;

// What a terminal may send: follow a session, message it, and apply a proposal whose class is
// `click`. The hub refuses every other input from a terminal, whatever its token.
export const TERMINAL_INPUTS: ReadonlySet<ClientInput["type"]> = new Set([
  "session.follow",
  "session.send",
  "proposal.apply",
]);

// What the hub sends a terminal: an approval reaches it as a notice, never as something to answer.
export const TerminalOutput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("notice"), text: z.string() }),
  z.object({ type: z.literal("error"), text: z.string() }),
  z.object({ type: z.literal("sessions"), sessions: z.array(ClientSession) }),
  z.object({ type: z.literal("activity"), reset: z.boolean(), activity: ClientActivity }),
  z.object({ type: z.literal("proposals"), proposals: z.array(Proposal) }),
]);
export type TerminalOutput = z.infer<typeof TerminalOutput>;
