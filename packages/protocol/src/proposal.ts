// A change the hub's agent proposes and the owner applies. The agent only proposes: the hub's
// code validates the change, shows its diff with a hash, and applies it when the owner clicks
// on that hash. A change that widens what agents can do takes a passkey on the web instead.
import { z } from "zod";
import { WorkstationName } from "./messages.ts";

export const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);

// The sections of hub.yaml a change replaces whole, `projects` aside.
export const CONFIG_SECTIONS = [
  "timezone",
  "budget",
  "sessions",
  "quietHours",
  "archive",
  "rotation",
  "waiting",
  "backup",
] as const;
export const ConfigSection = z.enum(CONFIG_SECTIONS);
export type ConfigSection = z.infer<typeof ConfigSection>;

// The entry of policy.yaml a change replaces: its base, a workstation's or a project's.
export const PolicyScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("base") }),
  z.object({ kind: z.literal("workstation"), name: WorkstationName }),
  z.object({ kind: z.literal("project"), name: z.string().min(1) }),
]);
export type PolicyScope = z.infer<typeof PolicyScope>;

// The waiting request a cancellation removed, as the undo of that cancellation puts it back.
export const WaitingSnapshot = z.object({
  id: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  workstations: z.array(z.string().min(1)).min(1),
  project: z.string().min(1).nullable(),
  cwd: z.string().min(1).nullable(),
  prompt: z.string(),
  label: z.string().min(1).nullable(),
  readOnly: z.boolean(),
  conversation: z.string().min(1).nullable(),
});
export type WaitingSnapshot = z.infer<typeof WaitingSnapshot>;

export const TerminalName = z
  .string()
  .trim()
  .min(1, "Name the terminal.")
  .max(64, "A terminal name is at most 64 characters.")
  .regex(/^[^\p{Cc}]+$/u, "A terminal name is one line of text.");

// A value given by the agent is checked against the file's own schema by the hub; null removes
// the section, the project or the entry.
export const ProposalChange = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("config"), section: ConfigSection, value: z.json().nullable() }),
  z.object({ kind: z.literal("project"), name: z.string().min(1), value: z.json().nullable() }),
  z.object({ kind: z.literal("policy"), scope: PolicyScope, value: z.json().nullable() }),
  z.object({
    kind: z.literal("grant.revoke"),
    workstation: z.string().min(1),
    ruleId: z.string().min(1),
    // Null for an always grant.
    sessionId: z.string().min(1).nullable(),
  }),
  z.object({ kind: z.literal("waiting.cancel"), id: z.string().min(1) }),
  // Only the hub's code produces it, as the undo of a cancellation.
  z.object({ kind: z.literal("waiting.restore"), request: WaitingSnapshot }),
  z.object({ kind: z.literal("workstation.accept"), code: z.string().min(1) }),
  // Its token is shown once, to the browser that applies it.
  z.object({ kind: z.literal("terminal.create"), name: TerminalName }),
  z.object({ kind: z.literal("passkey.remove"), id: z.string().min(1) }),
]);
export type ProposalChange = z.infer<typeof ProposalChange>;

// `click`: one click on the hash shown applies it, from any channel. `passkey`: it widens what
// agents can do (a looser policy, a workstation accepted, another backup recipient), and only a
// fresh passkey confirmation on the web applies it.
export const ProposalClass = z.enum(["click", "passkey"]);
export type ProposalClass = z.infer<typeof ProposalClass>;

export const ProposalId = z.string().regex(/^[0-9a-f]{6}$/);

export const Proposal = z.object({
  id: ProposalId,
  class: ProposalClass,
  // One line written by the hub's code.
  summary: z.string().min(1),
  // The file the change rewrites, null for one that touches no file.
  file: z.enum(["hub.yaml", "policy.yaml"]).nullable(),
  // A unified diff of that file; for a change without a file, the lines saying what it does.
  diff: z.string(),
  // Why a `passkey` proposal needs one; empty for a `click` proposal.
  widens: z.array(z.string().min(1)),
  // The policy each workstation is to hold once the change applies, by its hash, for every
  // workstation whose policy it changes: a policy.yaml edit, or a hub.yaml edit that moves a
  // project's directory. Empty when no policy changes.
  policies: z.array(z.object({ workstation: z.string().min(1), to: Sha256 })),
  // The applied change this one undoes, by its journal id.
  undoes: z.number().int().positive().nullable(),
  // SHA-256 of the change, the diff, the policies and the file's content it was computed from:
  // a click names it, so it applies exactly what was shown or nothing.
  hash: Sha256,
  createdAt: z.number().int().nonnegative(),
  change: ProposalChange,
});
export type Proposal = z.infer<typeof Proposal>;

// The owner's click on one proposal, by its id and the hash they were shown.
export const ProposalAnswer = z.object({ id: ProposalId, hash: Sha256 });
export type ProposalAnswer = z.infer<typeof ProposalAnswer>;

// `stale`: the file changed since, or the state the change acts on did; the agent proposes it
// again. `superseded`: newer proposals pushed it out.
export const ProposalOutcome = z.enum(["applied", "failed", "stale", "superseded"]);
export type ProposalOutcome = z.infer<typeof ProposalOutcome>;
