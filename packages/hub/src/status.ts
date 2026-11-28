// The hub's view of itself for the owner at a shell: a report served on a Unix socket in the
// state directory, and the `status` command that reads it. The same socket hands out recovery
// links. It is 0600 in a 0700 directory, so only the account running the hub can ask; nothing
// here listens on the network.
import { chmodSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { ApprovalGrant, ClientBudget, ClientWaiting } from "@pi-lot/protocol";
import type { LinkStore } from "@pi-lot/protocol/link";
import { defaultStateDir } from "./config.ts";
import type { Hub } from "./hub.ts";
import { activeSessions } from "./routing.ts";
import { oneLine } from "./untrusted.ts";
import type { Workstations } from "./workstations.ts";

const WEEK_MS = 7 * 24 * 3_600_000;

export const statusSocketPath = (stateDir: string): string => join(stateDir, "hub.sock");

export interface StatusReport {
  workstations: Array<{
    name: string;
    status: "pending" | "approved" | "revoked";
    online: boolean;
    activeSessions: number;
    // Messages still queued for the workstation, and what it says it still has queued for the hub.
    outbound: number | null;
    inbound: number | null;
    grants: ApprovalGrant[];
  }>;
  sessions: Array<{
    sessionId: string;
    workstation: string;
    status: string;
    cost: number;
    label: string | null;
  }>;
  approvals: ReturnType<Hub["pendingApprovals"]>;
  waiting: ClientWaiting[];
  limits: { perWorkstation: number | null; total: number | null; active: number };
  budget: ClientBudget;
  // ISO time of the last successful backup; null when none ran yet or backups are off.
  backup: { enabled: boolean; lastSuccess: string | null };
  // The verdicts on the hub's replies over the last seven days.
  feedback: { up: number; down: number };
}

export interface StatusSources {
  hub: Hub;
  workstations: Workstations;
  link: LinkStore;
  inboundQueued: ReadonlyMap<string, number>;
}

export function buildStatus({
  hub,
  workstations,
  link,
  inboundQueued,
}: StatusSources): StatusReport {
  const { registry, budget } = hub;
  const active = activeSessions(registry.sessions.values());
  return {
    workstations: workstations
      .list()
      .filter((w) => w.status !== "revoked")
      .map((w) => ({
        name: w.name,
        status: w.status,
        online: w.status === "approved" && registry.workers.get(w.name)?.online === true,
        activeSessions: active.filter((s) => s.worker === w.name).length,
        outbound: w.status === "approved" ? link.queue(w.publicKey).size() : null,
        inbound: w.status === "approved" ? (inboundQueued.get(w.publicKey) ?? null) : null,
        grants: w.status === "approved" ? (registry.workers.get(w.name)?.grants ?? []) : [],
      })),
    sessions: [...registry.sessions.values()]
      .filter((s) => s.status !== "exited" && s.status !== "failed")
      .map((s) => ({
        sessionId: s.sessionId,
        workstation: s.worker,
        status: s.status,
        cost: s.cost,
        label: s.label ?? null,
      })),
    approvals: hub.pendingApprovals(),
    waiting: hub.waiting.summaries(),
    limits: { ...budget.sessionLimits, active: active.length },
    budget: budget.status(),
    backup: {
      enabled: hub.backup?.enabled ?? false,
      lastSuccess:
        hub.backup?.lastSuccess == null ? null : new Date(hub.backup.lastSuccess).toISOString(),
    },
    feedback: hub.feedbackSince(Date.now() - WEEK_MS),
  };
}

// `recover` gives the link `pi-lot-hub recover` prints (see recovery.ts).
export function startStatusServer(
  path: string,
  report: () => StatusReport,
  recover?: () => string,
) {
  rmSync(path, { force: true });
  const server = Bun.serve({
    unix: path,
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/status") {
        return Response.json(report());
      }
      if (pathname === "/recover" && request.method === "POST" && recover) {
        return Response.json({ url: recover() });
      }
      return new Response("not found", { status: 404 });
    },
  });
  chmodSync(path, 0o600);
  return {
    stop: async () => {
      await server.stop(true);
      rmSync(path, { force: true });
    },
  };
}

export async function readStatus(path: string): Promise<StatusReport> {
  const response = await fetch("http://hub/status", { unix: path });
  if (!response.ok) {
    throw new Error(`the hub answered ${response.status}`);
  }
  return (await response.json()) as StatusReport;
}

const count = (n: number | null): string => (n === null ? "-" : String(n));

// A heading and its lines, at most `max` of them followed by how many more there are; every
// line when `max` is null.
export function section(
  heading: string,
  lines: readonly string[],
  max: number | null,
  bullet: string,
): string[] {
  const shown = max === null ? lines : lines.slice(0, max);
  const more = lines.length - shown.length;
  return [
    heading,
    ...(lines.length === 0 ? [`${bullet}none`] : shown),
    ...(more > 0 ? [`${bullet}… ${more} more`] : []),
  ];
}

// Workstations and sessions write the free text here: each field stays on its line.
// `maxLines` bounds each list, for the hub's LLM, and puts the summary first, since what the LLM
// reads is cut at its end; the owner's `status` prints the lists whole, then the summary.
export function formatStatus(report: StatusReport, maxLines: number | null = null): string {
  const { limits, budget } = report;
  const summary = [
    `Active sessions: ${limits.active} (limit ${count(limits.total)} in total, ${count(limits.perWorkstation)} per workstation)`,
    `Spent today: $${budget.spent.toFixed(2)}${budget.daily === null ? "" : ` of $${budget.daily.toFixed(2)}`}`,
    budget.quietHours === null
      ? "Quiet hours: none"
      : `Quiet hours: ${budget.quietHours.from} to ${budget.quietHours.to} ${budget.timezone}, ${budget.quietHours.on ? "on now" : "off now"}`,
    `Feedback this week: ${report.feedback.up} up, ${report.feedback.down} down`,
    !report.backup.enabled
      ? "Backup: off"
      : `Last backup: ${report.backup.lastSuccess === null ? "none yet" : report.backup.lastSuccess}`,
  ];
  const lists = [
    ...section(
      "Workstations",
      report.workstations.map((w) => {
        const state = w.status === "pending" ? "pending" : w.online ? "online" : "offline";
        return `  ${w.name}  ${state}  ${w.activeSessions} active  queue out ${count(w.outbound)}, in ${count(w.inbound)}`;
      }),
      maxLines,
      "  ",
    ),
    ...section(
      "Sessions",
      report.sessions.map(
        (s) =>
          `  ${oneLine(s.sessionId)}  ${s.workstation}  ${s.status}  $${s.cost.toFixed(2)}${s.label === null ? "" : `  "${oneLine(s.label)}"`}`,
      ),
      maxLines,
      "  ",
    ),
    ...section(
      "Approvals waiting",
      report.approvals.map(
        (a) =>
          `  ${oneLine(a.requestId)}  ${oneLine(a.sessionId)} on ${a.worker}: ${oneLine(a.rule)}`,
      ),
      maxLines,
      "  ",
    ),
    ...section(
      "Waiting for a workstation",
      report.waiting.map((w) => {
        const title = oneLine(w.label ?? w.prompt.trim().split("\n")[0] ?? "");
        return `  ${w.id}  ${w.workstations.join(" or ")}  since ${new Date(w.createdAt).toISOString()}, until ${new Date(w.expiresAt).toISOString()}  "${title}"${w.held === null ? "" : `  held: ${oneLine(w.held)}`}`;
      }),
      maxLines,
      "  ",
    ),
    ...section(
      "Grants",
      report.workstations.flatMap((w) =>
        w.grants.map((g) => {
          const scope = g.sessionId === null ? "always" : `session ${oneLine(g.sessionId)}`;
          return `  ${w.name}  ${oneLine(g.rule.id)}  ${scope}  since ${oneLine(g.grantedAt)}: ${oneLine(g.rule.description)}`;
        }),
      ),
      maxLines,
      "  ",
    ),
  ];
  return (maxLines === null ? [...lists, ...summary] : [...summary, ...lists]).join("\n");
}

// `pi-lot-hub status [--state-dir <dir>]`: returns the exit code.
export async function runStatus(
  argv: string[],
  env: Record<string, string | undefined>,
): Promise<number> {
  let stateDir: string;
  try {
    const { values } = parseArgs({
      args: argv,
      options: { "state-dir": { type: "string" } },
      strict: true,
    });
    stateDir = resolve(values["state-dir"] ?? env.PI_LOT_STATE_DIR ?? defaultStateDir(env));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 2;
  }
  const path = statusSocketPath(stateDir);
  try {
    process.stdout.write(`${formatStatus(await readStatus(path))}\n`);
    return 0;
  } catch {
    process.stderr.write(`No hub answers on ${path}: is it running with this state directory?\n`);
    return 1;
  }
}
