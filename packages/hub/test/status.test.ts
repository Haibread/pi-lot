import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_LIMITS } from "../src/budget.ts";
import { Hub } from "../src/hub.ts";
import {
  buildStatus,
  formatStatus,
  readStatus,
  runStatus,
  startStatusServer,
  statusSocketPath,
} from "../src/status.ts";
import { Store } from "../src/store.ts";
import { Workstations } from "../src/workstations.ts";
import { approvalRequest, fakeWorker, Registry, scriptedAgent, sequentialIds } from "./support.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function setup() {
  const store = new Store(":memory:");
  const registry = new Registry({ newId: sequentialIds() });
  const scripted = await scriptedAgent(registry);
  const hub = new Hub({ router: scripted.router, agent: scripted.agent, memory: scripted.memory });
  const workstations = new Workstations(store);
  const inboundQueued = new Map<string, number>();
  return {
    store,
    registry,
    hub,
    workstations,
    inboundQueued,
    report: () => buildStatus({ hub, workstations, link: store.link, inboundQueued }),
  };
}

const KEY = "key-1";
const GRANT = {
  rule: { id: "docker-run", description: "run a docker container" },
  sessionId: null,
  grantedAt: "2026-11-28T10:00:00.000Z",
};

describe("buildStatus", () => {
  test("reports workstations, sessions, queue sizes, approvals and limits", async () => {
    const { store, registry, hub, workstations, inboundQueued, report } = await setup();
    store.addPendingWorkstation({ publicKey: KEY, name: "dev-1", code: "ABCD-EFGH" });
    workstations.decide(KEY, "approve");
    fakeWorker(registry);
    hub.workerEvent("dev-1", { type: "approval.grants", body: { grants: [GRANT] } });
    registry.createSession({ worker: "dev-1", cwd: "/srv/repos/app", prompt: "go", label: "app" });
    hub.workerEvent("dev-1", { type: "approval.requested", body: approvalRequest() });
    store.link.queue(KEY).enqueue("session.abort", { sessionId: "s-1" });
    inboundQueued.set(KEY, 4);
    hub.budget.configure({ ...NO_LIMITS, sessions: { perWorkstation: 2, total: 5 } });

    const status = report();
    expect(status).toMatchObject({
      workstations: [
        {
          name: "dev-1",
          status: "approved",
          online: true,
          activeSessions: 1,
          outbound: 1,
          inbound: 4,
          grants: [GRANT],
        },
      ],
      sessions: [{ sessionId: "s-1", workstation: "dev-1", status: "starting", label: "app" }],
      approvals: [{ requestId: "apr-1", sessionId: "s-1", worker: "dev-1" }],
      limits: { perWorkstation: 2, total: 5, active: 1 },
    });
    expect(JSON.stringify(status)).not.toContain("git push");
  });

  test("leaves out ended sessions and revoked workstations", async () => {
    const { store, registry, workstations, report } = await setup();
    store.addPendingWorkstation({ publicKey: KEY, name: "dev-1", code: "ABCD-EFGH" });
    workstations.decide(KEY, "reject");
    registry.sessions.set("s-9", {
      sessionId: "s-9",
      worker: "dev-1",
      cwd: "/srv/repos/app",
      label: undefined,
      status: "exited",
      cost: 0,
    });
    expect(report()).toMatchObject({ workstations: [], sessions: [] });
  });
});

describe("formatStatus", () => {
  test("prints one line per workstation, session, approval, waiting request and grant", () => {
    const text = formatStatus({
      workstations: [
        {
          name: "dev-1",
          status: "approved",
          online: true,
          activeSessions: 1,
          outbound: 2,
          inbound: null,
          grants: [GRANT, { ...GRANT, sessionId: "s-1" }],
        },
        {
          name: "dev-2",
          status: "pending",
          online: false,
          activeSessions: 0,
          outbound: null,
          inbound: null,
          grants: [],
        },
      ],
      sessions: [
        { sessionId: "s-1", workstation: "dev-1", status: "running", cost: 0.5, label: "app" },
      ],
      approvals: [
        {
          requestId: "apr-1",
          sessionId: "s-1",
          worker: "dev-1",
          rule: "push to a protected branch",
        },
      ],
      waiting: [
        {
          id: "w-1",
          workstations: ["dev-2"],
          project: "app",
          cwd: null,
          label: null,
          prompt: "run the nightly benchmarks\nand report",
          createdAt: Date.parse("2026-11-28T09:00:00.000Z"),
          expiresAt: Date.parse("2026-11-29T09:00:00.000Z"),
          held: null,
        },
      ],
      limits: { perWorkstation: null, total: 8, active: 1 },
      budget: {
        spent: 1.25,
        daily: 10,
        quietHours: { on: true, from: "22:00", to: "07:00" },
        timezone: "Europe/Paris",
      },
      backup: { enabled: false, lastSuccess: null },
      feedback: { up: 3, down: 1 },
    });
    expect(text).toBe(
      [
        "Workstations",
        "  dev-1  online  1 active  queue out 2, in -",
        "  dev-2  pending  0 active  queue out -, in -",
        "Sessions",
        '  s-1  dev-1  running  $0.50  "app"',
        "Approvals waiting",
        "  apr-1  s-1 on dev-1: push to a protected branch",
        "Waiting for a workstation",
        '  w-1  dev-2  since 2026-11-28T09:00:00.000Z, until 2026-11-29T09:00:00.000Z  "run the nightly benchmarks"',
        "Grants",
        "  dev-1  docker-run  always  since 2026-11-28T10:00:00.000Z: run a docker container",
        "  dev-1  docker-run  session s-1  since 2026-11-28T10:00:00.000Z: run a docker container",
        "Active sessions: 1 (limit 8 in total, - per workstation)",
        "Spent today: $1.25 of $10.00",
        "Quiet hours: 22:00 to 07:00 Europe/Paris, on now",
        "Feedback this week: 3 up, 1 down",
        "Backup: off",
      ].join("\n"),
    );
  });
});

describe("formatStatus quiet hours and backup lines", () => {
  const base = {
    workstations: [],
    sessions: [],
    approvals: [],
    waiting: [],
    limits: { perWorkstation: null, total: null, active: 0 },
    budget: { spent: 0, daily: null, quietHours: null, timezone: null },
    feedback: { up: 0, down: 0 },
  };
  test("says when no quiet hours are set", () => {
    expect(formatStatus({ ...base, backup: { enabled: false, lastSuccess: null } })).toContain(
      "\nQuiet hours: none\n",
    );
  });
  test("shows the last success, or that none ran yet", () => {
    const last = (backup: { enabled: boolean; lastSuccess: string | null }) =>
      formatStatus({ ...base, backup })
        .split("\n")
        .at(-1);
    expect(last({ enabled: true, lastSuccess: "2026-11-28T03:00:00.000Z" })).toBe(
      "Last backup: 2026-11-28T03:00:00.000Z",
    );
    expect(last({ enabled: true, lastSuccess: null })).toBe("Last backup: none yet");
  });
});

describe("status socket", () => {
  const stateDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-lot-status-"));
    dirs.push(dir);
    return dir;
  };

  test("serves the report to its owner only, and goes away when stopped", async () => {
    const { report } = await setup();
    const path = statusSocketPath(stateDir());
    const server = startStatusServer(path, report);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await readStatus(path)).toEqual(JSON.parse(JSON.stringify(report())));
    const other = await fetch("http://hub/elsewhere", { unix: path });
    expect(other.status).toBe(404);
    await server.stop();
    expect(() => statSync(path)).toThrow();
  });

  test("a stale socket left by a crash does not stop the next hub", async () => {
    const { report } = await setup();
    const path = statusSocketPath(stateDir());
    Bun.listen({ unix: path, socket: { data() {} } }).stop(true);
    const server = startStatusServer(path, report);
    expect((await readStatus(path)).sessions).toEqual([]);
    await server.stop();
  });

  test("the command prints the report of the hub in the state directory", async () => {
    const { report } = await setup();
    const dir = stateDir();
    const server = startStatusServer(statusSocketPath(dir), report);
    const written: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => {
      written.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(await runStatus(["--state-dir", dir], {})).toBe(0);
    } finally {
      process.stdout.write = write;
    }
    expect(written.join("")).toStartWith("Workstations\n  none\nSessions\n  none\n");
    await server.stop();
  });

  test("the command fails with a message when no hub answers", async () => {
    const errors: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => {
      errors.push(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(await runStatus(["--state-dir", stateDir()], {})).toBe(1);
      expect(await runStatus(["--nope"], {})).toBe(2);
    } finally {
      process.stderr.write = write;
    }
    expect(errors[0]).toContain("No hub answers");
  });
});
