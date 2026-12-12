import { renderMarkdown } from "./format.ts";
import type { Logger } from "./log.ts";
import type { ChatApi } from "./matrix.ts";

export type AgentProgress =
  | { type: "tool_start"; id: string; tool: string; args: unknown }
  | { type: "tool_end"; id: string; isError: boolean };

export interface StatusOptions {
  delayMs: number;
  updateIntervalMs: number;
  maxVisibleSteps: number;
}

export const DEFAULT_STATUS_OPTIONS: StatusOptions = {
  delayMs: 20_000,
  updateIntervalMs: 2_000,
  maxVisibleSteps: 10,
};

type StepState = "running" | "done" | "failed";
export type StatusOutcome = "done" | "failed" | "interrupted";
type Outcome = "running" | StatusOutcome;

interface Step {
  id: string;
  label: string;
  state: StepState;
}

const DETAIL_KEYS = [
  "command",
  "path",
  "file_path",
  "pattern",
  "url",
  "query",
  "question",
];
const MAX_DETAIL_CHARS = 80;
const STEP_ICONS: Record<StepState, string> = {
  running: "▸",
  done: "✓",
  failed: "✗",
};
const HEADERS: Record<Outcome, string> = {
  running: "⏳ Working",
  done: "✅ Done",
  failed: "❌ Failed",
  interrupted: "⏹ Interrupted",
};

// The status of a run cut short by a crash, from its last written body.
export function interruptedStatus(body: string): string {
  const [header = "", ...steps] = body.split("\n");
  return [
    header.replace(HEADERS.running, HEADERS.interrupted),
    ...steps.map((line) =>
      line.startsWith(`${STEP_ICONS.running} `)
        ? `${STEP_ICONS.failed}${line.slice(STEP_ICONS.running.length)}`
        : line,
    ),
  ].join("\n");
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) {
    return `${seconds} s`;
  }
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

const SECRET_NAME =
  "(?:password|passwd|token|secret|api[-_]?key|private[-_]?key)";
const REDACTIONS: [RegExp, string][] = [
  [/\b(authorization|cookie|x-api-key)(\s*[:=]\s*)[^'"\n]+/gi, "$1$2***"],
  [/\b(bearer)\s+[^\s'"]+/gi, "$1 ***"],
  [
    new RegExp(`(--?[\\w-]*${SECRET_NAME}[\\w-]*)(=|\\s+)[^\\s'";&|]+`, "gi"),
    "$1$2***",
  ],
  [new RegExp(`\\b(\\w*${SECRET_NAME}\\w*)=[^\\s'";&|]+`, "gi"), "$1=***"],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/gi, "$1***@"],
];

// The status is posted in the room: values that look like credentials in a
// command are masked, by their usual shapes only.
export function redactSecrets(text: string): string {
  return REDACTIONS.reduce(
    (redacted, [pattern, replacement]) =>
      redacted.replace(pattern, replacement),
    text,
  );
}

export function describeStep(tool: string, args: unknown): string {
  const record =
    typeof args === "object" && args !== null
      ? (args as Record<string, unknown>)
      : {};
  const raw = DETAIL_KEYS.map((key) => record[key]).find(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  if (!raw) {
    return tool;
  }
  const line = redactSecrets(raw.replace(/\s+/g, " ").trim()).replaceAll(
    "`",
    "'",
  );
  const detail =
    line.length > MAX_DETAIL_CHARS
      ? `${line.slice(0, MAX_DETAIL_CHARS - 1)}…`
      : line;
  return `${tool} \`${detail}\``;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

// One status message per answer: posted once the run has lasted `delayMs` and
// used a tool, then edited in place, at most every `updateIntervalMs`.
export class StatusMessage {
  private readonly roomId: string;
  private readonly chat: ChatApi;
  private readonly options: StatusOptions;
  private readonly log: Logger;
  private readonly onWrite?: (eventId: string, body: string) => void;
  private readonly startedAt = Date.now();
  private readonly steps: Step[] = [];
  private readonly delayTimer: NodeJS.Timeout;
  private flushTimer?: NodeJS.Timeout;
  private chain: Promise<void> = Promise.resolve();
  private eventId?: string;
  private lastWriteAt = 0;
  private delayElapsed = false;
  private shown = false;
  private finished = false;

  constructor(
    roomId: string,
    chat: ChatApi,
    options: StatusOptions,
    log: Logger,
    onWrite?: (eventId: string, body: string) => void,
  ) {
    this.roomId = roomId;
    this.chat = chat;
    this.options = options;
    this.log = log;
    this.onWrite = onWrite;
    this.delayTimer = setTimeout(() => {
      this.delayElapsed = true;
      this.showIfDue();
    }, options.delayMs);
  }

  onProgress(progress: AgentProgress): void {
    if (this.finished) {
      return;
    }
    if (progress.type === "tool_start") {
      this.steps.push({
        id: progress.id,
        label: describeStep(progress.tool, progress.args),
        state: "running",
      });
    } else {
      const step = this.steps.find((candidate) => candidate.id === progress.id);
      if (step) {
        step.state = progress.isError ? "failed" : "done";
      }
    }
    if (this.shown) {
      this.scheduleUpdate();
    } else {
      this.showIfDue();
    }
  }

  async finish(outcome: StatusOutcome): Promise<void> {
    if (this.finished) {
      await this.chain;
      return;
    }
    this.finished = true;
    clearTimeout(this.delayTimer);
    clearTimeout(this.flushTimer);
    if (this.shown) {
      if (outcome !== "done") {
        for (const step of this.steps) {
          if (step.state === "running") {
            step.state = "failed";
          }
        }
      }
      this.enqueue(() => this.edit(outcome));
    }
    await this.chain;
  }

  private showIfDue(): void {
    if (this.shown || !this.delayElapsed || this.steps.length === 0) {
      return;
    }
    this.shown = true;
    this.enqueue(async () => {
      const [body, html] = this.render("running");
      this.lastWriteAt = Date.now();
      this.eventId = await this.chat.sendText(this.roomId, body, html);
      this.onWrite?.(this.eventId, body);
      this.log.debug(
        { roomId: this.roomId, steps: this.steps.length },
        "posted status message",
      );
    });
  }

  private scheduleUpdate(): void {
    if (this.flushTimer) {
      return;
    }
    const wait = Math.max(
      0,
      this.lastWriteAt + this.options.updateIntervalMs - Date.now(),
    );
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.enqueue(() => this.edit("running"));
    }, wait);
  }

  private async edit(outcome: Outcome): Promise<void> {
    if (!this.eventId) {
      return;
    }
    const [body, html] = this.render(outcome);
    this.lastWriteAt = Date.now();
    await this.chat.editText(this.roomId, this.eventId, body, html);
    this.onWrite?.(this.eventId, body);
  }

  private render(outcome: Outcome): [string, string] {
    const { maxVisibleSteps } = this.options;
    const hidden = Math.max(0, this.steps.length - maxVisibleSteps);
    const lines = [
      `${HEADERS[outcome]} · ${plural(this.steps.length, "step")} · ${formatDuration(Date.now() - this.startedAt)}`,
    ];
    if (hidden > 0) {
      lines.push(`… and ${plural(hidden, "earlier step")}`);
    }
    for (const step of this.steps.slice(hidden)) {
      lines.push(`${STEP_ICONS[step.state]} ${step.label}`);
    }
    const body = lines.join("\n");
    return [body, renderMarkdown(body)];
  }

  private enqueue(task: () => Promise<void>): void {
    this.chain = this.chain.then(task).catch((error: unknown) => {
      this.log.warn(
        { roomId: this.roomId, err: error },
        "status update failed",
      );
    });
  }
}
