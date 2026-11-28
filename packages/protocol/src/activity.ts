// What a session is doing as it runs: its tool calls and assistant text, the files it changed,
// and its context use. All of it is session output: untrusted, shown as text only.
import { z } from "zod";

export const EVENT_LINE_MAX_CHARS = 200;
export const EVENT_OUTPUT_MAX_CHARS = 1000;
export const EVENT_OUTPUT_MAX_LINES = 12;
export const EVENT_TEXT_MAX_CHARS = 2000;
export const ACTIVITY_MAX_EVENTS = 100;
export const ACTIVITY_KEPT_EVENTS = 200;
export const CHANGES_MAX_FILES = 200;

export const ToolStatus = z.enum(["running", "ok", "error"]);
export type ToolStatus = z.infer<typeof ToolStatus>;

export const StreamEvent = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("tool"),
    id: z.string().min(1).max(EVENT_LINE_MAX_CHARS),
    at: z.iso.datetime(),
    tool: z.string().min(1).max(EVENT_LINE_MAX_CHARS),
    input: z.string().max(EVENT_LINE_MAX_CHARS),
    status: ToolStatus,
    output: z.string().max(EVENT_OUTPUT_MAX_CHARS),
  }),
  z.object({
    kind: z.literal("text"),
    at: z.iso.datetime(),
    text: z.string().max(EVENT_TEXT_MAX_CHARS),
  }),
]);
export type StreamEvent = z.infer<typeof StreamEvent>;

// Null line counts mark a binary file.
export const FileChange = z.object({
  path: z.string().min(1).max(1024),
  added: z.number().int().nonnegative().nullable(),
  removed: z.number().int().nonnegative().nullable(),
});
export type FileChange = z.infer<typeof FileChange>;

// `total` counts every changed file, `files` the first CHANGES_MAX_FILES of them.
export const Changes = z.object({
  files: z.array(FileChange).max(CHANGES_MAX_FILES),
  total: z.number().int().nonnegative(),
});
export type Changes = z.infer<typeof Changes>;

export const ContextUse = z.object({
  tokens: z.number().int().nonnegative().nullable(),
  window: z.number().int().positive(),
  percent: z.number().nonnegative().nullable(),
});
export type ContextUse = z.infer<typeof ContextUse>;

export const SessionTurn = z.object({
  startedAt: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
});
export type SessionTurn = z.infer<typeof SessionTurn>;

// The hub marks a turn a terminal's message started or steered: the terminal is a limited client.
export const TurnFrom = z.enum(["terminal"]);
export type TurnFrom = z.infer<typeof TurnFrom>;

export const ClientTurn = SessionTurn.extend({ from: TurnFrom.nullable() });
export type ClientTurn = z.infer<typeof ClientTurn>;

export const ClientActivity = z.object({
  sessionId: z.string().min(1),
  events: z.array(StreamEvent).max(ACTIVITY_KEPT_EVENTS),
  // Events no longer kept, or never received: dropped by the worker or pushed out since.
  earlier: z.number().int().nonnegative(),
  changes: Changes.nullable(),
  context: ContextUse.nullable(),
  turn: ClientTurn.nullable(),
});
export type ClientActivity = z.infer<typeof ClientActivity>;

export function emptyActivity(sessionId: string): ClientActivity {
  return { sessionId, events: [], earlier: 0, changes: null, context: null, turn: null };
}

// A tool call arrives when it starts and again when it ends, under the same id: the end
// replaces the start where it is. Past `max`, the oldest events go, counted in `overflow`.
export function mergeEvents(
  events: StreamEvent[],
  batch: StreamEvent[],
  max: number,
): { events: StreamEvent[]; overflow: number } {
  const merged = [...events];
  for (const event of batch) {
    const at =
      event.kind === "tool"
        ? merged.findIndex((known) => known.kind === "tool" && known.id === event.id)
        : -1;
    if (at === -1) {
      merged.push(event);
    } else {
      merged[at] = event;
    }
  }
  const overflow = Math.max(0, merged.length - max);
  return { events: merged.slice(overflow), overflow };
}

// What a page holds after an `activity` output: the hub's snapshot on `reset`, or the batch
// merged the way the hub merged it, with the hub's latest changes, context and turn.
export function applyActivity(
  held: ClientActivity | null,
  update: { reset: boolean; activity: ClientActivity },
): ClientActivity {
  const { reset, activity } = update;
  if (reset || held === null || held.sessionId !== activity.sessionId) {
    return activity;
  }
  return {
    ...activity,
    events: mergeEvents(held.events, activity.events, ACTIVITY_KEPT_EVENTS).events,
  };
}
