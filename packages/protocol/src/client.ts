import { z } from "zod";
import { ApprovalAnswer, ApprovalOutcome, ApprovalRequest } from "./messages.ts";

export const ClientInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message"), text: z.string().min(1) }),
  ApprovalAnswer.extend({ type: z.literal("approval.answer") }),
  z.object({
    type: z.literal("workstation.decide"),
    publicKey: z.string().min(1),
    decision: z.enum(["approve", "reject", "revoke"]),
  }),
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
});
export type ClientWorkstation = z.infer<typeof ClientWorkstation>;

export const ClientOutput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("reply"), text: z.string() }),
  z.object({ type: z.literal("notice"), text: z.string() }),
  z.object({ type: z.literal("queued"), position: z.number().int().positive() }),
  z.object({ type: z.literal("error"), text: z.string() }),
  z.object({ type: z.literal("approval"), approval: ClientApproval }),
  z.object({ type: z.literal("workstations"), workstations: z.array(ClientWorkstation) }),
  z.object({
    type: z.literal("approval.resolved"),
    requestId: z.string().min(1),
    outcome: ApprovalOutcome,
  }),
]);
export type ClientOutput = z.infer<typeof ClientOutput>;
