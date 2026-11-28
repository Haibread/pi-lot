// What the hub agent's read tools answer, built from what the hub already holds: the report
// `status` prints, the sessions browsers see and the settings last loaded.
import type { ClientPolicyChange, ClientSession, ClientTurn, ContextUse } from "@pi-lot/protocol";
import type { PolicyState } from "./policy.ts";
import { describeProjects } from "./routing.ts";
import type { Settings } from "./settings.ts";
import { buildStatus, type StatusReport, type StatusSources, section } from "./status.ts";
import { fit, oneLine } from "./untrusted.ts";

export interface HubFacts {
  status(): StatusReport;
  sessions(): ClientSession[];
  // Null for a hub started without a configuration file.
  settings(): Settings | null;
  policyChanges(): ClientPolicyChange[];
  policyStates(): PolicyState[];
}

export function hubFacts(sources: StatusSources): HubFacts {
  const { hub } = sources;
  return {
    status: () => buildStatus(sources),
    sessions: () => hub.sessionSummaries(),
    settings: () => hub.settings,
    policyChanges: () => hub.policies.pending(),
    policyStates: () => hub.policies.states(),
  };
}

// The registry keeps sessions, and a workstation sends grants and approvals, without a bound:
// each list a read tool shows stops there, and the whole of a read stops at READ_CHARS.
export const MAX_LINES = 30;
export const READ_CHARS = 12_000;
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
    `- ${oneLine(s.sessionId)} on ${s.workstation} in ${oneLine(s.cwd)} [${s.status}, $${s.cost.toFixed(2)}]${s.label === null ? "" : ` "${oneLine(s.label)}"`}`,
    describeTurn(s.turn, now),
    describeContext(s.context),
  ].filter((part) => part !== null);
  return parts.join("; ");
}

// The same sessions as `status` and the state block: a lost session may come back.
const ended = (s: ClientSession) => s.status === "exited" || s.status === "failed";

export function formatSessions(
  sessions: readonly ClientSession[],
  options: { ended: boolean },
  now: number = Date.now(),
): string {
  const shown = sessions.filter((s) => options.ended || !ended(s)).reverse();
  const heading = options.ended
    ? "Sessions, newest first, exited and failed ones included:"
    : "Sessions, newest first (exited and failed ones left out):";
  return section(
    heading,
    shown.map((s) => describeSession(s, now)),
    MAX_LINES,
    "- ",
  ).join("\n");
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

function describeState(state: PolicyState): string {
  const version =
    state.version === null ? "the built-in policy" : `version ${oneLine(state.version)}`;
  const file = state.upToDate ? "what policy.yaml asks for" : "not what policy.yaml asks for";
  const refused =
    state.refused === null ? "" : `; refused the last update: ${oneLine(state.refused)}`;
  return `- ${state.workstation}: ${version}, ${file}${refused}`;
}

// The directories and the texts come from a workstation's refusal, too.
function describeChange(change: ClientPolicyChange): string {
  const shown = change.loosens.slice(0, MAX_LINES);
  const more = change.loosens.length - shown.length;
  const loosens = shown
    .map((c) => `${c.directory === null ? "base" : oneLine(c.directory)}: ${oneLine(c.text)}`)
    .join("; ");
  return `- ${change.workstation}${change.version === null ? "" : ` to ${change.version}`}, loosens ${loosens}${more > 0 ? `; … ${more} more` : ""}`;
}

export function formatConfig(
  settings: Settings,
  changes: readonly ClientPolicyChange[],
  states: readonly PolicyState[],
): string {
  const { rotation, backup } = settings;
  // What a read is cut at its end loses comes last: the projects, the policy file and the
  // accepted rules, whose length the owner decides.
  return [
    "Configuration: hub.yaml, the rules and policy.yaml as last loaded, and the policy each workstation holds.",
    ...describeLimits(settings),
    `Archive retention: ${settings.retentionDays} days`,
    `Hub session renewed after ${rotation.idleHours} h without a message or at ${rotation.contextPercent}% of its context`,
    `Background requests wait up to ${settings.waitHours} h for an offline workstation`,
    backup === null
      ? "Backup: off"
      : `Backup: daily into ${backup.directory}, encrypted to ${backup.recipient}, the last ${backup.keep} kept`,
    `Rules: ${settings.rulesFile === null ? "the built-in prompt" : settings.rulesFile}`,
    ...section(
      "Policy each workstation holds, once what was sent to it is applied:",
      states.map(describeState),
      MAX_LINES,
      "- ",
    ),
    ...section(
      "Loosenings waiting for the user's passkey on the web, not applied until then:",
      changes.map(describeChange),
      MAX_LINES,
      "- ",
    ),
    describeProjects(settings.projects),
    settings.policyFile === null
      ? "Policy file: none, the built-in policy for every workstation"
      : `Policy file, as loaded: ${settings.policyFile}\n${Bun.YAML.stringify(settings.policy, null, 2).trimEnd()}`,
    settings.accepted === null
      ? "Accepted rules: none"
      : `Accepted rules, at the end of your rules:\n${settings.accepted}`,
  ].join("\n");
}
