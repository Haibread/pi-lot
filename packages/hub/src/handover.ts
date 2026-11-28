// When the hub replaces its LLM session, and what the new session is handed: a summary the
// previous one wrote and the last exchanges of the conversation, bounded and marked untrusted.
import type { HistoryEntry } from "@pi-lot/protocol";
import { formatHit } from "./archive.ts";
import { fit, untrusted } from "./untrusted.ts";

export interface Rotation {
  idleHours: number;
  contextPercent: number;
}

export const DEFAULT_ROTATION: Rotation = { idleHours: 4, contextPercent: 50 };

export type RotationReason =
  | { kind: "idle"; hours: number }
  | { kind: "context"; percent: number }
  | { kind: "request" }
  | { kind: "restart" };

export const NEW_COMMAND = "/new";

// Counted on the escaped text the LLM reads, like the notes of a turn's prompt.
export const SUMMARY_ROOM = 3_000;
export const EXCHANGES_ROOM = 6_000;
export const EXCHANGES_LIMIT = 20;

function hours(value: number): string {
  return `${value} hour${value === 1 ? "" : "s"}`;
}

export function describeReason(reason: RotationReason): string {
  switch (reason.kind) {
    case "idle":
      return `after ${hours(reason.hours)} without a message from the user`;
    case "context":
      return `with its context ${Math.round(reason.percent)}% full`;
    case "request":
      return `at the user's request (${NEW_COMMAND})`;
    case "restart":
      return "when the hub restarted";
  }
}

// The newest exchanges that fit the room, oldest first.
function exchanges(entries: readonly HistoryEntry[]): string[] {
  const lines: string[] = [];
  let room = EXCHANGES_ROOM;
  for (const entry of [...entries].reverse()) {
    const line = formatHit({ source: "message", ...entry });
    if (line.length > room) {
      break;
    }
    lines.unshift(line);
    room -= line.length;
  }
  return lines;
}

export function handOver(
  reason: RotationReason,
  summary: string | null,
  entries: readonly HistoryEntry[],
): string {
  const parts = [
    `A new hub session starts here: the previous one ended ${describeReason(reason)}. This is what it hands over; the state above is current.`,
  ];
  if (summary !== null) {
    const source = "summary by the previous hub session";
    const room = SUMMARY_ROOM - untrusted(source, "").length;
    parts.push(untrusted(source, fit(summary, room, "…")));
  }
  const lines = exchanges(entries);
  parts.push(
    lines.length > 0 ? ["The last exchanges, oldest first:", ...lines].join("\n") : "No exchange.",
  );
  return `<handover>\n${parts.join("\n")}\n</handover>`;
}
