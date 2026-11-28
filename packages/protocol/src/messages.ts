import { z } from "zod";

export const SessionStatus = z.enum(["running", "idle", "exited"]);
export type SessionStatus = z.infer<typeof SessionStatus>;

export const SessionSummary = z.object({
  sessionId: z.string().min(1),
  cwd: z.string().min(1),
  status: SessionStatus,
});
export type SessionSummary = z.infer<typeof SessionSummary>;

export const Delivery = z.enum(["steer", "followUp"]);
export type Delivery = z.infer<typeof Delivery>;

export const HubCommands = {
  "session.create": z.object({
    sessionId: z.string().min(1),
    cwd: z.string().min(1),
    prompt: z.string().min(1),
    label: z.string().min(1).optional(),
  }),
  "session.send": z.object({
    sessionId: z.string().min(1),
    text: z.string().min(1),
    delivery: Delivery.optional(),
  }),
} as const;

export const WorkerEvents = {
  "worker.hello": z.object({
    name: z.string().min(1),
    allowedDirs: z.array(z.string().min(1)),
    piVersion: z.string().min(1),
    sessions: z.array(SessionSummary),
  }),
  "session.started": z.object({
    sessionId: z.string().min(1),
    cwd: z.string().min(1),
  }),
  "session.finished": z.object({
    sessionId: z.string().min(1),
    excerpt: z.string(),
  }),
  "session.error": z.object({
    sessionId: z.string().min(1),
    message: z.string(),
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
