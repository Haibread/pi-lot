import { isAbsolute, normalize, relative } from "node:path";
import type {
  ApprovalGrant,
  Delivery,
  HubCommand,
  SessionSummary,
  WorkerEvent,
} from "@pi-lot/protocol";

export type HubSessionStatus =
  | "starting"
  | SessionSummary["status"]
  | "failed"
  | "interrupted"
  | "lost";

export interface WorkerRecord {
  name: string;
  allowedDirs: string[];
  piVersion: string;
  online: boolean;
  // As the workstation last reported them: it is the source of truth for its grants.
  grants: ApprovalGrant[];
  // False when the workstation's queue is full and the command was not accepted.
  send: (command: HubCommand) => boolean;
}

export interface SessionRecord {
  sessionId: string;
  worker: string;
  cwd: string;
  label: string | undefined;
  status: HubSessionStatus;
  cost: number;
  // The last result the session reported, truncated: session output, untrusted.
  result?: string | undefined;
}

export interface SessionPersistence {
  load(): SessionRecord[];
  save(session: SessionRecord): void;
}

export type RegistryResult<T> = { ok: true; value: T } | { ok: false; error: string };

export const ENDED: ReadonlySet<HubSessionStatus> = new Set(["exited", "failed", "lost"]);

function within(dir: string, root: string): boolean {
  const rel = relative(normalize(root), normalize(dir));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export class Registry {
  readonly workers = new Map<string, WorkerRecord>();
  readonly sessions = new Map<string, SessionRecord>();
  #newId: () => string;
  #persistence: SessionPersistence | undefined;
  #listeners: Array<() => void> = [];
  #spendListeners: Array<(delta: number) => void> = [];
  // The names of the workstations the owner enrolled, connected since the hub started or not.
  enrolled: () => string[] = () => [];

  constructor(options: { newId?: () => string; persistence?: SessionPersistence } = {}) {
    this.#newId = options.newId ?? (() => `s-${crypto.randomUUID().slice(0, 8)}`);
    this.#persistence = options.persistence;
    for (const session of this.#persistence?.load() ?? []) {
      this.sessions.set(session.sessionId, session);
    }
  }

  onChange(listener: () => void): void {
    this.#listeners.push(listener);
  }

  // Called with the cost a session added, from the cumulative figure its workstation reports.
  onSpend(listener: (delta: number) => void): void {
    this.#spendListeners.push(listener);
  }

  // The workstation is the source of truth for its sessions: it reports them on every
  // connection. A session the hub knew there and the workstation no longer reports is lost.
  connectWorker(
    hello: Pick<
      WorkerEvent<"worker.hello">["body"],
      "name" | "allowedDirs" | "piVersion" | "sessions"
    > &
      Partial<Pick<WorkerEvent<"worker.hello">["body"], "grants">>,
    send: WorkerRecord["send"],
  ): SessionRecord[] {
    this.workers.set(hello.name, {
      name: hello.name,
      allowedDirs: hello.allowedDirs,
      piVersion: hello.piVersion,
      online: true,
      grants: hello.grants ?? [],
      send,
    });
    const reported = new Set<string>();
    for (const summary of hello.sessions) {
      reported.add(summary.sessionId);
      const known = this.sessions.get(summary.sessionId);
      this.#save({
        sessionId: summary.sessionId,
        worker: hello.name,
        cwd: summary.cwd,
        label: known?.label,
        status: summary.status,
        cost: known?.cost ?? 0,
        result: known?.result,
      });
    }
    const lost: SessionRecord[] = [];
    for (const session of this.sessions.values()) {
      if (
        session.worker === hello.name &&
        !reported.has(session.sessionId) &&
        session.status !== "starting" &&
        !ENDED.has(session.status)
      ) {
        session.status = "lost";
        this.#save(session);
        lost.push(session);
      }
    }
    // A workstation coming back can start what waits for it, even when it reports no session.
    this.#changed();
    return lost;
  }

  knows(name: string): boolean {
    return this.workers.has(name) || this.enrolled().includes(name);
  }

  // Unknown until the workstation has connected once since the hub started.
  allows(name: string, cwd: string): boolean {
    const worker = this.workers.get(name);
    return worker === undefined || worker.allowedDirs.some((root) => within(cwd, root));
  }

  disconnectWorker(name: string): void {
    const worker = this.workers.get(name);
    if (worker) {
      worker.online = false;
    }
  }

  apply(worker: string, event: WorkerEvent): SessionRecord | undefined {
    if (!("sessionId" in event.body)) {
      return undefined;
    }
    const session = this.sessions.get(event.body.sessionId);
    if (!session || session.worker !== worker) {
      return undefined;
    }
    switch (event.type) {
      case "session.started":
        session.status = "running";
        session.cwd = event.body.cwd;
        break;
      case "session.finished":
        session.status = "idle";
        session.result = event.body.excerpt;
        if (event.body.cost !== undefined) {
          const delta = event.body.cost - session.cost;
          session.cost = event.body.cost;
          if (delta > 0) {
            for (const listener of this.#spendListeners) {
              listener(delta);
            }
          }
        }
        break;
      case "session.interrupted":
        session.status = "interrupted";
        break;
      case "session.error":
        if (session.status === "starting") {
          session.status = "failed";
        }
        break;
      default:
        return session;
    }
    this.#save(session);
    return session;
  }

  createSession(request: {
    worker: string;
    cwd: string;
    prompt: string;
    label?: string | undefined;
    readOnly?: boolean;
    baseBranch?: string | undefined;
  }): RegistryResult<SessionRecord> {
    const worker = this.workers.get(request.worker);
    if (!worker) {
      return { ok: false, error: `unknown workstation ${request.worker}` };
    }
    if (!worker.online) {
      return { ok: false, error: `workstation ${request.worker} is offline` };
    }
    if (!worker.allowedDirs.some((root) => within(request.cwd, root))) {
      return {
        ok: false,
        error: `${request.cwd} is not inside a directory ${request.worker} allows`,
      };
    }
    const session: SessionRecord = {
      sessionId: this.#newId(),
      worker: worker.name,
      cwd: request.cwd,
      label: request.label,
      status: "starting",
      cost: 0,
    };
    const accepted = worker.send({
      type: "session.create",
      body: {
        sessionId: session.sessionId,
        cwd: session.cwd,
        prompt: request.prompt,
        ...(request.label === undefined ? {} : { label: request.label }),
        ...(request.readOnly ? { readOnly: true } : {}),
        ...(request.baseBranch === undefined ? {} : { baseBranch: request.baseBranch }),
      },
    });
    if (!accepted) {
      return { ok: false, error: `the queue to ${worker.name} is full` };
    }
    this.#save(session);
    return { ok: true, value: session };
  }

  sendToSession(
    sessionId: string,
    text: string,
    delivery?: Delivery,
  ): RegistryResult<SessionRecord> {
    const target = this.#live(sessionId);
    if (!target.ok) {
      return target;
    }
    const body = { sessionId, text, ...(delivery === undefined ? {} : { delivery }) };
    if (!target.value.worker.send({ type: "session.send", body })) {
      return { ok: false, error: `the queue to ${target.value.worker.name} is full` };
    }
    target.value.session.status = "running";
    this.#save(target.value.session);
    return { ok: true, value: target.value.session };
  }

  abortSession(sessionId: string): RegistryResult<SessionRecord> {
    const target = this.#live(sessionId);
    if (!target.ok) {
      return target;
    }
    if (!target.value.worker.send({ type: "session.abort", body: { sessionId } })) {
      return { ok: false, error: `the queue to ${target.value.worker.name} is full` };
    }
    return { ok: true, value: target.value.session };
  }

  #save(session: SessionRecord): void {
    this.sessions.set(session.sessionId, session);
    this.#persistence?.save(session);
    this.#changed();
  }

  #changed(): void {
    for (const listener of this.#listeners) {
      listener();
    }
  }

  #live(sessionId: string): RegistryResult<{ session: SessionRecord; worker: WorkerRecord }> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: `unknown session ${sessionId}` };
    }
    const worker = this.workers.get(session.worker);
    if (!worker?.online) {
      return { ok: false, error: `workstation ${session.worker} is offline` };
    }
    if (ENDED.has(session.status)) {
      return { ok: false, error: `session ${sessionId} is ${session.status}` };
    }
    return { ok: true, value: { session, worker } };
  }

  describe(): string {
    const workers = [
      ...[...this.workers.values()].map(
        (w) =>
          `- ${w.name} (${w.online ? "online" : "offline"}, pi ${w.piVersion}) allows ${w.allowedDirs.join(", ")}`,
      ),
      ...this.enrolled()
        .filter((name) => !this.workers.has(name))
        .map((name) => `- ${name} (offline, not connected since the hub started)`),
    ];
    const sessions = [...this.sessions.values()]
      .filter((s) => s.status !== "exited" && s.status !== "failed")
      .map(
        (s) =>
          `- ${s.sessionId} on ${s.worker} in ${s.cwd} [${s.status}, $${s.cost.toFixed(2)}]${s.label ? ` "${s.label}"` : ""}`,
      );
    return [
      "Workstations:",
      ...(workers.length > 0 ? workers : ["- none connected"]),
      "Sessions:",
      ...(sessions.length > 0 ? sessions : ["- none"]),
    ].join("\n");
  }
}
