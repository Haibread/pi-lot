import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  ACTIVITY_MAX_EVENTS,
  type Changes,
  type ContextUse,
  EVENT_LINE_MAX_CHARS,
  EVENT_OUTPUT_MAX_CHARS,
  EVENT_OUTPUT_MAX_LINES,
  EVENT_TEXT_MAX_CHARS,
  mergeEvents,
  type SessionTurn,
  type StreamEvent,
  truncateExcerpt,
  type WorkerEvent,
} from "@pi-lot/protocol";
import { log } from "./log.ts";

export const FLUSH_MS = 1000;
// While the hub is unreachable, or its queue is backed up, the batch waits in memory.
export const HELD_RETRY_MS = 5000;

export interface ActivityOptions {
  sessionId: string;
  readOnlyTools: readonly string[];
  emit: (event: WorkerEvent<"session.activity">) => void;
  canSend: () => boolean;
  // Null when Pi does not report them, or the session tracks no changes.
  changes: () => Promise<Changes | null>;
  context: () => Promise<ContextUse | null>;
  flushMs?: number;
}

const INPUT_KEYS = ["command", "pattern", "path", "file_path", "url", "query"];

function oneLine(text: string, max: number): string {
  return truncateExcerpt(text.replace(/\s+/g, " ").trim(), max);
}

export function describeInput(args: unknown): string {
  if (args !== null && typeof args === "object") {
    const record = args as Record<string, unknown>;
    const parts = INPUT_KEYS.map((key) => record[key]).filter(
      (value): value is string => typeof value === "string",
    );
    if (parts.length > 0) {
      return oneLine(parts.join(" "), EVENT_LINE_MAX_CHARS);
    }
  }
  return oneLine(JSON.stringify(args) ?? "", EVENT_LINE_MAX_CHARS);
}

function texts(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        part?.type === "text" && typeof part.text === "string",
    )
    .map((part) => part.text)
    .join("\n");
}

export function outputPreview(result: unknown): string {
  const content =
    result !== null && typeof result === "object" && "content" in result
      ? (result as { content: unknown }).content
      : result;
  const lines = texts(content).replace(/\s+$/, "").split("\n");
  return truncateExcerpt(lines.slice(0, EVENT_OUTPUT_MAX_LINES).join("\n"), EVENT_OUTPUT_MAX_CHARS);
}

// Turns one session's Pi events into `session.activity` batches: at most one per flush
// interval, so a busy session costs the link one message a second, not one per event.
export class SessionActivity {
  #options: ActivityOptions;
  #pending: StreamEvent[] = [];
  // Pi gives a tool call's input when it starts only.
  #toolStarts = new Map<string, { at: string; input: string }>();
  #dropped = 0;
  #turn: SessionTurn | null = null;
  #turnDirty = false;
  #changesDirty = false;
  #contextDirty = false;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #flushing: Promise<void> = Promise.resolve();

  constructor(options: ActivityOptions) {
    this.#options = options;
  }

  observe(event: JsonAgentSessionEvent): void {
    const at = new Date().toISOString();
    switch (event.type) {
      case "agent_start":
        this.#turn = { startedAt: at, endedAt: null };
        this.#turnDirty = true;
        break;
      case "agent_settled":
        if (this.#turn) {
          this.#turn = { ...this.#turn, endedAt: at };
          this.#turnDirty = true;
        }
        this.#contextDirty = true;
        this.#changesDirty = true;
        break;
      case "tool_execution_start": {
        const input = describeInput(event.args);
        this.#toolStarts.set(event.toolCallId, { at, input });
        this.#push({
          kind: "tool",
          id: truncateExcerpt(event.toolCallId, EVENT_LINE_MAX_CHARS),
          at,
          tool: truncateExcerpt(event.toolName, EVENT_LINE_MAX_CHARS),
          input,
          status: "running",
          output: "",
        });
        break;
      }
      case "tool_execution_end": {
        const started = this.#toolStarts.get(event.toolCallId) ?? { at, input: "" };
        this.#toolStarts.delete(event.toolCallId);
        this.#push({
          kind: "tool",
          id: truncateExcerpt(event.toolCallId, EVENT_LINE_MAX_CHARS),
          at: started.at,
          tool: truncateExcerpt(event.toolName, EVENT_LINE_MAX_CHARS),
          input: started.input,
          status: event.isError ? "error" : "ok",
          output: outputPreview(event.result),
        });
        if (!this.#options.readOnlyTools.includes(event.toolName)) {
          this.#changesDirty = true;
        }
        break;
      }
      case "message_end": {
        if (event.message.role !== "assistant") {
          return;
        }
        const text = texts(event.message.content).trim();
        if (text.length > 0) {
          this.#push({ kind: "text", at, text: truncateExcerpt(text, EVENT_TEXT_MAX_CHARS) });
        }
        this.#contextDirty = true;
        break;
      }
      default:
        return;
    }
    this.#schedule(this.#options.flushMs ?? FLUSH_MS);
  }

  // Sends what is pending now, unless the hub cannot take it.
  flush(): Promise<void> {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#flushing = this.#flushing.then(() => this.#send());
    return this.#flushing;
  }

  stop(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  #dirty(): boolean {
    return (
      this.#pending.length > 0 ||
      this.#dropped > 0 ||
      this.#turnDirty ||
      this.#changesDirty ||
      this.#contextDirty
    );
  }

  #push(event: StreamEvent): void {
    const { events, overflow } = mergeEvents(this.#pending, [event], ACTIVITY_MAX_EVENTS);
    this.#pending = events;
    this.#dropped += overflow;
  }

  #schedule(delay: number): void {
    if (this.#timer === null) {
      this.#timer = setTimeout(() => {
        this.#timer = null;
        void this.flush();
      }, delay);
    }
  }

  async #send(): Promise<void> {
    if (!this.#dirty()) {
      return;
    }
    if (!this.#options.canSend()) {
      this.#schedule(HELD_RETRY_MS);
      return;
    }
    const events = this.#pending.splice(0);
    const dropped = this.#dropped;
    this.#dropped = 0;
    const turn = this.#turnDirty ? this.#turn : null;
    this.#turnDirty = false;
    const changesDirty = this.#changesDirty;
    const contextDirty = this.#contextDirty;
    this.#changesDirty = false;
    this.#contextDirty = false;
    const [changes, context] = await Promise.all([
      changesDirty ? this.#options.changes().catch(() => null) : null,
      contextDirty ? this.#options.context().catch(() => null) : null,
    ]);
    if (events.length === 0 && dropped === 0 && !turn && !changes && !context) {
      return;
    }
    log.debug("session.activity", {
      sessionId: this.#options.sessionId,
      events: events.length,
      dropped,
      files: changes?.total,
    });
    this.#options.emit({
      type: "session.activity",
      body: {
        sessionId: this.#options.sessionId,
        events,
        dropped,
        ...(changes ? { changes } : {}),
        ...(context ? { context } : {}),
        ...(turn ? { turn } : {}),
      },
    });
  }
}
