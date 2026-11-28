import type {
  ApprovalGrant,
  Changes,
  ClientApproval,
  ClientBudget,
  ClientSession,
  ClientWaiting,
  ClientWorkstation,
  SessionTurn,
} from "@pi-lot/protocol";

// Each status has a shape of its own; colour only reinforces it.
export type Glyph = "run" | "approval" | "idle" | "exit" | "lost" | "on" | "off" | "pending";
export type Tone = "amber" | "red" | null;

export interface StatusView {
  glyph: Glyph;
  word: string;
  tone: Tone;
  pulse: boolean;
}

const SESSION_STATUS: Record<ClientSession["status"], StatusView> = {
  starting: { glyph: "run", word: "Starting", tone: null, pulse: true },
  running: { glyph: "run", word: "Running", tone: null, pulse: true },
  idle: { glyph: "idle", word: "Idle", tone: null, pulse: false },
  interrupted: { glyph: "idle", word: "Interrupted", tone: null, pulse: false },
  exited: { glyph: "exit", word: "Exited", tone: null, pulse: false },
  failed: { glyph: "lost", word: "Failed", tone: "red", pulse: false },
  lost: { glyph: "lost", word: "Lost", tone: "red", pulse: false },
};

const ENDED: ReadonlySet<ClientSession["status"]> = new Set(["exited", "failed", "lost"]);

export function isActive(session: ClientSession): boolean {
  return !ENDED.has(session.status);
}

export const NEEDS_APPROVAL: StatusView = {
  glyph: "approval",
  word: "Needs approval",
  tone: "amber",
  pulse: false,
};

export function waitingStatus(request: ClientWaiting): StatusView {
  return request.held === null
    ? { glyph: "idle", word: "Waiting", tone: null, pulse: false }
    : { glyph: "idle", word: "Held", tone: "amber", pulse: false };
}

export function waitingTitle(request: ClientWaiting): string {
  return request.label ?? firstLine(request.prompt);
}

export function sessionStatus(session: ClientSession, approvals: ClientApproval[]): StatusView {
  if (approvals.some((a) => a.sessionId === session.sessionId)) {
    return NEEDS_APPROVAL;
  }
  return SESSION_STATUS[session.status];
}

export function workstationStatus(workstation: ClientWorkstation): StatusView {
  if (workstation.status === "pending") {
    return { glyph: "pending", word: "Pending enrolment", tone: "amber", pulse: false };
  }
  return workstation.online
    ? { glyph: "on", word: "Online", tone: null, pulse: false }
    : { glyph: "off", word: "Offline", tone: null, pulse: false };
}

export function sessionTitle(session: ClientSession): string {
  return session.label ?? session.sessionId;
}

export function enrolled(workstations: ClientWorkstation[]): ClientWorkstation[] {
  return workstations.filter((w) => w.status === "approved");
}

export function pendingEnrolments(workstations: ClientWorkstation[]): ClientWorkstation[] {
  return workstations.filter((w) => w.status === "pending");
}

export interface GrantRow {
  workstation: ClientWorkstation;
  grant: ApprovalGrant;
}

export function grantRows(workstations: ClientWorkstation[]): GrantRow[] {
  return enrolled(workstations)
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .flatMap((workstation) =>
      workstation.grants
        .toSorted((a, b) => a.grantedAt.localeCompare(b.grantedAt))
        .map((grant) => ({ workstation, grant })),
    );
}

// A grant given again after a revocation is a new row, not the one still marked as revoking.
export function grantKey({ workstation, grant }: GrantRow): string {
  return [workstation.publicKey, grant.rule.id, grant.sessionId ?? "", grant.grantedAt].join(" ");
}

export function grantScope(grant: ApprovalGrant): string {
  return grant.sessionId === null ? "Always" : `Session ${grant.sessionId}`;
}

export function spend(sessions: ClientSession[]): number {
  return sessions.reduce((total, s) => total + s.cost, 0);
}

export function money(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

// What the header and Overview show as the spend: today's, when the hub reports it.
export function spentToday(budget: ClientBudget | null, sessions: ClientSession[]): number {
  return budget?.spent ?? spend(sessions);
}

export function overBudget(budget: ClientBudget | null): boolean {
  return budget?.daily != null && budget.spent >= budget.daily;
}

export function spendAgainstBudget(budget: ClientBudget | null, sessions: ClientSession[]): string {
  const spent = money(spentToday(budget, sessions));
  return budget?.daily == null ? spent : `${spent} / ${money(budget.daily)}`;
}

export function quietHoursWords(budget: ClientBudget | null): string {
  const hours = budget?.quietHours;
  if (!hours) {
    return "None";
  }
  return hours.on ? `On until ${hours.to}` : `Off, ${hours.from} to ${hours.to}`;
}

export function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  );
}

// The session Live follows: the one asked for, else the first running, else the first active.
export function followed(sessions: ClientSession[], id: string | null): ClientSession | undefined {
  if (id !== null) {
    return sessions.find((s) => s.sessionId === id);
  }
  return (
    sessions.find((s) => s.status === "running" || s.status === "starting") ??
    sessions.find(isActive)
  );
}

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) {
    return `${seconds} s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes} min`;
  }
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

// Null until the session has run a turn, or when a running turn has no end to count to.
export function elapsedMs(turn: SessionTurn | null, running: boolean, now: number): number | null {
  if (turn === null) {
    return null;
  }
  const start = Date.parse(turn.startedAt);
  if (turn.endedAt !== null) {
    return Date.parse(turn.endedAt) - start;
  }
  return running ? now - start : null;
}

export function tokenCount(n: number): string {
  if (n >= 1_000_000) {
    return `${Number((n / 1_000_000).toFixed(1))}M`;
  }
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

export function lineTotals(changes: Changes): { added: number; removed: number } {
  return changes.files.reduce(
    (total, file) => ({
      added: total.added + (file.added ?? 0),
      removed: total.removed + (file.removed ?? 0),
    }),
    { added: 0, removed: 0 },
  );
}

// "packages/hub/src/registry.ts" → ["registry.ts", "packages/hub/src/"].
export function splitPath(path: string): [string, string] {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? [path, ""] : [path.slice(slash + 1), path.slice(0, slash + 1)];
}

// Fits the stream's time column whatever the locale's clock.
export function clockTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

export function shortDate(iso: string): string {
  return new Date(iso).toLocaleString([], {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function shortTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
