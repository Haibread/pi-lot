import { isAbsolute, normalize, relative } from "node:path";
import type { HubCommand, SessionSummary, WorkerEvent } from "@pi-lot/protocol";

export type HubSessionStatus = "starting" | SessionSummary["status"] | "failed";

export interface WorkerRecord {
  name: string;
  allowedDirs: string[];
  piVersion: string;
  online: boolean;
  send: (command: HubCommand) => void;
}

export interface SessionRecord {
  sessionId: string;
  worker: string;
  cwd: string;
  label: string | undefined;
  status: HubSessionStatus;
}

export type RegistryResult<T> = { ok: true; value: T } | { ok: false; error: string };

function within(dir: string, root: string): boolean {
  const rel = relative(normalize(root), normalize(dir));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export class Registry {
  readonly workers = new Map<string, WorkerRecord>();
  readonly sessions = new Map<string, SessionRecord>();
  #newId: () => string;

  constructor(newId: () => string = () => `s-${crypto.randomUUID().slice(0, 8)}`) {
    this.#newId = newId;
  }

  connectWorker(
    hello: Pick<
      WorkerEvent<"worker.hello">["body"],
      "name" | "allowedDirs" | "piVersion" | "sessions"
    >,
    send: WorkerRecord["send"],
  ): void {
    this.workers.set(hello.name, {
      name: hello.name,
      allowedDirs: hello.allowedDirs,
      piVersion: hello.piVersion,
      online: true,
      send,
    });
    for (const session of hello.sessions) {
      const known = this.sessions.get(session.sessionId);
      this.sessions.set(session.sessionId, {
        sessionId: session.sessionId,
        worker: hello.name,
        cwd: session.cwd,
        label: known?.label,
        status: session.status,
      });
    }
  }

  disconnectWorker(name: string): void {
    const worker = this.workers.get(name);
    if (worker) {
      worker.online = false;
    }
  }

  apply(worker: string, event: WorkerEvent): SessionRecord | undefined {
    if (event.type === "worker.hello") {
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
        break;
      case "session.error":
        if (session.status === "starting") {
          session.status = "failed";
        }
        break;
    }
    return session;
  }

  createSession(request: {
    worker: string;
    cwd: string;
    prompt: string;
    label?: string | undefined;
    readOnly?: boolean;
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
    };
    this.sessions.set(session.sessionId, session);
    worker.send({
      type: "session.create",
      body: {
        sessionId: session.sessionId,
        cwd: session.cwd,
        prompt: request.prompt,
        ...(request.label === undefined ? {} : { label: request.label }),
        ...(request.readOnly ? { readOnly: true } : {}),
      },
    });
    return { ok: true, value: session };
  }

  sendToSession(sessionId: string, text: string): RegistryResult<SessionRecord> {
    const target = this.#live(sessionId);
    if (!target.ok) {
      return target;
    }
    target.value.worker.send({ type: "session.send", body: { sessionId, text } });
    target.value.session.status = "running";
    return { ok: true, value: target.value.session };
  }

  abortSession(sessionId: string): RegistryResult<SessionRecord> {
    const target = this.#live(sessionId);
    if (!target.ok) {
      return target;
    }
    target.value.worker.send({ type: "session.abort", body: { sessionId } });
    return { ok: true, value: target.value.session };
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
    if (session.status === "exited" || session.status === "failed") {
      return { ok: false, error: `session ${sessionId} is ${session.status}` };
    }
    return { ok: true, value: { session, worker } };
  }

  describe(): string {
    const workers = [...this.workers.values()].map(
      (w) =>
        `- ${w.name} (${w.online ? "online" : "offline"}, pi ${w.piVersion}) allows ${w.allowedDirs.join(", ")}`,
    );
    const sessions = [...this.sessions.values()].map(
      (s) =>
        `- ${s.sessionId} on ${s.worker} in ${s.cwd} [${s.status}]${s.label ? ` "${s.label}"` : ""}`,
    );
    return [
      "Workstations:",
      ...(workers.length > 0 ? workers : ["- none connected"]),
      "Sessions:",
      ...(sessions.length > 0 ? sessions : ["- none"]),
    ].join("\n");
  }
}
