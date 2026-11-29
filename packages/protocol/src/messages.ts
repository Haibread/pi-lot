import { z } from "zod";
import { ACTIVITY_MAX_EVENTS, Changes, ContextUse, SessionTurn, StreamEvent } from "./activity.ts";
import { BranchName } from "./names.ts";

export { BranchName };

export const SessionStatus = z.enum(["running", "idle", "exited"]);
export type SessionStatus = z.infer<typeof SessionStatus>;

export const SessionSummary = z.object({
  sessionId: z.string().min(1),
  cwd: z.string().min(1),
  status: SessionStatus,
});
export type SessionSummary = z.infer<typeof SessionSummary>;

export const WorkstationName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);

export const Delivery = z.enum(["steer", "followUp"]);
export type Delivery = z.infer<typeof Delivery>;

export const HubCommands = {
  "hub.challenge": z.object({
    nonce: z.string().min(32),
  }),
  "hub.pending": z.object({
    code: z.string().min(1),
  }),
  "hub.welcome": z.object({
    name: z.string().min(1),
    lastReceived: z.number().int().nonnegative(),
  }),
  "link.ack": z.object({
    seq: z.number().int().positive(),
  }),
  "session.create": z.object({
    sessionId: z.string().min(1),
    cwd: z.string().min(1),
    prompt: z.string().min(1),
    label: z.string().min(1).optional(),
    readOnly: z.boolean().optional(),
    baseBranch: BranchName.optional(),
  }),
  "session.send": z.object({
    sessionId: z.string().min(1),
    text: z.string().min(1),
    delivery: Delivery.optional(),
  }),
  "session.abort": z.object({
    sessionId: z.string().min(1),
  }),
} as const;

export const WorkerEvents = {
  "worker.hello": z.object({
    name: WorkstationName,
    publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
    allowedDirs: z.array(z.string().min(1)),
    piVersion: z.string().min(1),
    sessions: z.array(SessionSummary),
    lastReceived: z.number().int().nonnegative(),
  }),
  "link.ack": z.object({
    seq: z.number().int().positive(),
  }),
  "link.status": z.object({
    queued: z.number().int().nonnegative(),
  }),
  "session.started": z.object({
    sessionId: z.string().min(1),
    cwd: z.string().min(1),
  }),
  "session.finished": z.object({
    sessionId: z.string().min(1),
    excerpt: z.string(),
    cost: z.number().nonnegative().optional(),
  }),
  "session.interrupted": z.object({
    sessionId: z.string().min(1),
    reason: z.string(),
  }),
  "session.error": z.object({
    sessionId: z.string().min(1),
    message: z.string(),
  }),
  // At most one per session per flush interval; `dropped` counts the events the worker
  // discarded since the last one, while the hub was unreachable.
  "session.activity": z.object({
    sessionId: z.string().min(1),
    events: z.array(StreamEvent).max(ACTIVITY_MAX_EVENTS),
    dropped: z.number().int().nonnegative(),
    changes: Changes.optional(),
    context: ContextUse.optional(),
    turn: SessionTurn.optional(),
  }),
} as const;

export type HubCommandType = keyof typeof HubCommands;
export type WorkerEventType = keyof typeof WorkerEvents;
export type HubCommand<T extends HubCommandType = HubCommandType> = {
  [K in T]: { type: K; body: z.infer<(typeof HubCommands)[K]> };
}[T];
export type WorkerEvent<T extends WorkerEventType = WorkerEventType> = {
  [K in T]: { type: K; body: z.infer<(typeof WorkerEvents)[K]> };
}[T];

export const EXCERPT_MAX_CHARS = 2000;

export function truncateExcerpt(text: string, max = EXCERPT_MAX_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
