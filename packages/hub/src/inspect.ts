// What the hub agent's read tools answer, built from what the hub already holds: the report
// `status` prints, the sessions browsers see and the settings last loaded.
import type { ClientPolicyChange, ClientSession, ClientTurn, ContextUse } from "@pi-lot/protocol";
import { ENDED } from "./registry.ts";
import { describeProjects } from "./routing.ts";
import type { Settings } from "./settings.ts";
import { buildStatus, type StatusReport, type StatusSources } from "./status.ts";
import { fit } from "./untrusted.ts";

export interface HubFacts {
  status(): StatusReport;
  sessions(): ClientSession[];
  // Null for a hub started without a configuration file.
  settings(): Settings | null;
  policyChanges(): ClientPolicyChange[];
}

export function hubFacts(sources: StatusSources): HubFacts {
  const { hub } = sources;
  return {
    status: () => buildStatus(sources),
    sessions: () => hub.sessionSummaries(),
    settings: () => hub.settings,
    policyChanges: () => hub.policies.pending(),
  };
}

export const RESULT_CHARS = 4000;

const MINUTE_MS = 60_000;

export function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / MINUTE_MS);
  if (minutes < 1) {
    return "under a minute";
  }
  if (minutes < 60) {
    return `${minutes} min`;
  }
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
}

function describeTurn(turn: ClientTurn | null, now: number): string {
  if (turn === null) {
    return "no turn yet";
  }
  const from = turn.from === "terminal" ? " from a terminal" : "";
  const started = Date.parse(turn.startedAt);
  if (turn.endedAt === null) {
    return `turn${from} running for ${formatDuration(now - started)}, since ${turn.startedAt}`;
  }
  return `last turn${from} took ${formatDuration(Date.parse(turn.endedAt) - started)}, ended ${turn.endedAt}`;
}

function describeContext(context: ContextUse | null): string | null {
  if (context === null) {
    return null;
  }
  if (context.percent === null) {
    return `context ${context.tokens ?? "?"} tokens of ${context.window}`;
  }
  return `context ${Math.round(context.percent)}% of ${context.window} tokens`;
}

function describeSession(s: ClientSession, now: number): string {
  const parts = [
    `- ${s.sessionId} on ${s.workstation} in ${s.cwd} [${s.status}, $${s.cost.toFixed(2)}]${s.label === null ? "" : ` "${s.label}"`}`,
    describeTurn(s.turn, now),
    describeContext(s.context),
  ].filter((part) => part !== null);
  return parts.join("; ");
}

const ended = (s: ClientSession) => (ENDED as ReadonlySet<string>).has(s.status);

export function formatSessions(
  sessions: readonly ClientSession[],
  options: { ended: boolean },
  now: number = Date.now(),
): string {
  const shown = sessions.filter((s) => options.ended || !ended(s));
  const heading = options.ended
    ? "Sessions, ended ones included:"
    : "Sessions (ended ones left out):";
  return [
    heading,
    ...(shown.length > 0 ? shown.map((s) => describeSession(s, now)) : ["- none"]),
  ].join("\n");
}

export function formatSession(session: ClientSession, now: number = Date.now()): string {
  const result =
    session.result === null
      ? "No result yet."
      : `Last result:\n${fit(session.result, RESULT_CHARS, "… (cut)")}`;
  return `${describeSession(session, now)}\n${result}`;
}

function describeLimits({ limits }: Settings): string[] {
  const { perWorkstation, total } = limits.sessions;
  const sessions = [
    perWorkstation === null ? null : `${perWorkstation} per workstation`,
    total === null ? null : `${total} in total`,
  ].filter((part) => part !== null);
  return [
    `Time zone: ${limits.timezone ?? "none, days count in UTC"}`,
    `Daily budget: ${limits.dailyBudget === null ? "none" : `$${limits.dailyBudget.toFixed(2)}`}`,
    `Session limits: ${sessions.length > 0 ? sessions.join(", ") : "none"}`,
    `Quiet hours: ${limits.quietHours === null ? "none" : `${limits.quietHours.from} to ${limits.quietHours.to}`}`,
  ];
}

function describeChange(change: ClientPolicyChange): string {
  const loosens = change.loosens
    .map((c) => `${c.directory === null ? "base" : c.directory}: ${c.text}`)
    .join("; ");
  return `- ${change.workstation}${change.version === null ? "" : ` to ${change.version}`}, loosens ${loosens}`;
}

export function formatConfig(settings: Settings, changes: readonly ClientPolicyChange[]): string {
  const { rotation, backup } = settings;
  return [
    "Configuration in effect: hub.yaml as last loaded, the rules and policy.yaml.",
    ...describeLimits(settings),
    `Archive retention: ${settings.retentionDays} days`,
    `Hub session renewed after ${rotation.idleHours} h without a message or at ${rotation.contextPercent}% of its context`,
    `Background requests wait up to ${settings.waitHours} h for an offline workstation`,
    backup === null
      ? "Backup: off"
      : `Backup: daily into ${backup.directory}, encrypted to ${backup.recipient}, the last ${backup.keep} kept`,
    describeProjects(settings.projects),
    `Rules: ${settings.rulesFile === null ? "the built-in prompt" : settings.rulesFile}`,
    settings.accepted === null
      ? "Accepted rules: none"
      : `Accepted rules, at the end of your rules:\n${settings.accepted}`,
    settings.policyFile === null
      ? "Policy: the built-in policy on every workstation"
      : `Policy: ${settings.policyFile}\n${Bun.YAML.stringify(settings.policy, null, 2).trimEnd()}`,
    "Policy changes waiting for the user's passkey on the web:",
    ...(changes.length > 0 ? changes.map(describeChange) : ["- none"]),
  ].join("\n");
}
