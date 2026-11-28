import { Budget } from "./budget.ts";
import type { Registry, RegistryResult, SessionRecord } from "./registry.ts";
import type { Project } from "./settings.ts";
import { type WaitingRequest, WaitingRequests } from "./waiting.ts";

// What the hub's LLM says of a request whose workstation is offline: a background one waits
// for it, an urgent one is refused with the alternatives.
export type Urgency = "background" | "urgent";

export interface CreateRequest {
  project?: string | undefined;
  workstation?: string | undefined;
  cwd?: string | undefined;
  prompt: string;
  label?: string | undefined;
  readOnly?: boolean;
  urgency?: Urgency | undefined;
}

export type Created =
  | {
      kind: "started";
      session: SessionRecord;
      // Preferred workstations of the project passed over because they were offline.
      skipped: string[];
    }
  | { kind: "waiting"; request: WaitingRequest };

export type Launch =
  | { kind: "offline" }
  | { kind: "held"; workstation: string; reason: string }
  | { kind: "started"; session: SessionRecord }
  | { kind: "failed"; error: string };

// A session is active while it starts or runs a turn; one waiting for a message loads nothing.
export function activeSessions(sessions: Iterable<SessionRecord>): SessionRecord[] {
  return [...sessions].filter((s) => s.status === "starting" || s.status === "running");
}

// `@<workstation>` at the start of a message, then whitespace and the message itself.
const DESIGNATION = /^@([A-Za-z0-9][A-Za-z0-9._-]*)(?:\s+([\s\S]*))?$/;

export function parseDesignation(text: string): { workstation: string; text: string } | null {
  const match = DESIGNATION.exec(text.trim());
  if (!match?.[1]) {
    return null;
  }
  return { workstation: match[1], text: (match[2] ?? "").trim() };
}

// Resolves where the hub agent's tools act. The workstation the user designated for the
// current turn is enforced here, by code, whatever the LLM asks for.
export class Router {
  readonly registry: Registry;
  readonly budget: Budget;
  readonly waiting: WaitingRequests;
  #projects: Project[];
  #designated: string | null = null;
  // The conversation whose turn is running, which a waiting request remembers.
  origin: string | null = null;
  // Called with each session the hub's tools start.
  started: (session: SessionRecord) => void = () => {};
  // Called with each request the hub's tools leave waiting for a workstation.
  queued: (request: WaitingRequest) => void = () => {};

  constructor(
    registry: Registry,
    projects: Project[] = [],
    budget = new Budget(),
    waiting = new WaitingRequests(),
  ) {
    this.registry = registry;
    this.#projects = projects;
    this.budget = budget;
    this.waiting = waiting;
  }

  get projects(): readonly Project[] {
    return this.#projects;
  }

  setProjects(projects: Project[]): void {
    this.#projects = projects;
  }

  get designated(): string | null {
    return this.#designated;
  }

  designate(workstation: string | null): void {
    this.#designated = workstation;
  }

  createSession(request: CreateRequest): RegistryResult<Created> {
    if (request.project !== undefined && request.cwd !== undefined) {
      return { ok: false, error: "give a project or a cwd, not both" };
    }
    if (
      this.#designated !== null &&
      request.workstation !== undefined &&
      request.workstation !== this.#designated
    ) {
      return { ok: false, error: `the user designated ${this.#designated} for this message` };
    }
    const workstation = request.workstation ?? this.#designated ?? undefined;
    let project: Project | undefined;
    let cwd = request.cwd;
    let candidates: string[];
    if (request.project !== undefined) {
      project = this.#projects.find((p) => p.name === request.project);
      if (!project) {
        return { ok: false, error: `unknown project ${request.project}` };
      }
      cwd = project.path;
      const [first = ""] = project.workstations;
      candidates =
        workstation !== undefined
          ? [workstation]
          : project.offline === "refuse"
            ? [first]
            : project.workstations;
    } else if (cwd === undefined) {
      return { ok: false, error: "give a project, or a workstation and a cwd" };
    } else if (workstation === undefined) {
      return { ok: false, error: "give a workstation with the cwd" };
    } else {
      candidates = [workstation];
    }
    const online = candidates.find((name) => this.registry.workers.get(name)?.online === true);
    if (online === undefined) {
      return this.#offline(request, candidates, cwd, project);
    }
    const refusal = this.#refusal(online);
    if (refusal !== null) {
      return { ok: false, error: refusal };
    }
    const result = this.#start(online, cwd, project, request);
    if (!result.ok) {
      return result;
    }
    this.started(result.value);
    return {
      ok: true,
      value: {
        kind: "started",
        session: result.value,
        skipped: candidates.slice(0, candidates.indexOf(online)),
      },
    };
  }

  // Starts a waiting request on the first of its workstations that is online, under the limits
  // and the budget of the moment.
  launch(request: WaitingRequest): Launch {
    const online = request.workstations.find(
      (name) => this.registry.workers.get(name)?.online === true,
    );
    if (online === undefined) {
      return { kind: "offline" };
    }
    let project: Project | undefined;
    let cwd = request.cwd;
    if (request.project !== null) {
      project = this.#projects.find((p) => p.name === request.project);
      if (!project) {
        return { kind: "failed", error: `project ${request.project} is no longer declared` };
      }
      cwd = project.path;
    }
    if (cwd === null) {
      return { kind: "failed", error: "the request names no directory" };
    }
    const refusal = this.#refusal(online);
    if (refusal !== null) {
      return { kind: "held", workstation: online, reason: refusal };
    }
    const result = this.#start(online, cwd, project, {
      prompt: request.prompt,
      label: request.label ?? undefined,
      readOnly: request.readOnly,
    });
    return result.ok
      ? { kind: "started", session: result.value }
      : { kind: "failed", error: result.error };
  }

  #start(
    workstation: string,
    cwd: string,
    project: Project | undefined,
    request: Pick<CreateRequest, "prompt" | "label" | "readOnly">,
  ): RegistryResult<SessionRecord> {
    return this.registry.createSession({
      worker: workstation,
      cwd,
      prompt: request.prompt,
      label: request.label ?? project?.name,
      readOnly: request.readOnly === true,
      baseBranch: project?.baseBranch,
    });
  }

  // None of the workstations the request may run on is online: a background request waits for
  // them, an urgent one is refused with what the LLM can offer instead. The limits and the
  // budget apply when it starts, not here.
  #offline(
    request: CreateRequest,
    candidates: string[],
    cwd: string,
    project: Project | undefined,
  ): RegistryResult<Created> {
    const known = candidates.filter((name) => this.registry.knows(name));
    if (known.length === 0) {
      return {
        ok: false,
        error:
          candidates.length === 1
            ? `unknown workstation ${candidates[0]}`
            : `no workstation of project ${project?.name} is enrolled (${candidates.join(", ")})`,
      };
    }
    const elsewhere =
      project === undefined ? known.find((name) => !this.registry.allows(name, cwd)) : undefined;
    if (elsewhere !== undefined) {
      return { ok: false, error: `${cwd} is not inside a directory ${elsewhere} allows` };
    }
    const offline =
      known.length === 1
        ? `${known[0]} is offline`
        : `no workstation of project ${project?.name} is online (${known.join(", ")})`;
    if (request.urgency === "background") {
      const added = this.waiting.add({
        workstations: known,
        project: project?.name ?? null,
        cwd: project === undefined ? cwd : null,
        prompt: request.prompt,
        label: request.label ?? null,
        readOnly: request.readOnly === true,
        conversation: this.origin,
      });
      if (!added.ok) {
        return { ok: false, error: `${offline}, and ${added.error}` };
      }
      this.queued(added.value);
      return { ok: true, value: { kind: "waiting", request: added.value } };
    }
    return { ok: false, error: `${offline}. ${this.#alternatives(known, cwd, project)}` };
  }

  #alternatives(candidates: string[], cwd: string, project: Project | undefined): string {
    const others = [...this.registry.workers.values()]
      .filter(
        (worker) =>
          worker.online &&
          !candidates.includes(worker.name) &&
          (project === undefined
            ? this.registry.allows(worker.name, cwd)
            : project.workstations.includes(worker.name)),
      )
      .map((worker) => worker.name);
    const options: string[] = [];
    const [other] = others;
    if (other !== undefined) {
      options.push(
        this.#designated === null
          ? `start it now on ${others.join(" or ")}, with workstation ${other}`
          : `the user designated ${this.#designated}: they can send the message again starting with @${other}`,
      );
    }
    const back = candidates.length === 1 ? candidates[0] : "one of them";
    options.push(
      `wait: call create_session again with urgency "background", and the hub's code starts it when ${back} is back, within ${this.waiting.hours} h`,
    );
    return `Offer the user: ${options.join("; or ")}.`;
  }

  // Why a session may not start on this workstation now, written for the hub's LLM to relay.
  #refusal(workstation: string): string | null {
    return this.budget.refusal() ?? this.#sessionRefusal(workstation);
  }

  #sessionRefusal(workstation: string): string | null {
    const { perWorkstation, total } = this.budget.sessionLimits;
    const active = activeSessions(this.registry.sessions.values());
    if (total !== null && active.length >= total) {
      return `${active.length} sessions are active, the limit is ${total}: wait for one to finish, or the owner raises sessions.total in hub.yaml and sends /reload`;
    }
    const here = active.filter((session) => session.worker === workstation).length;
    if (perWorkstation !== null && here >= perWorkstation) {
      return `${here} sessions are active on ${workstation}, the limit is ${perWorkstation}: wait for one to finish, start it on another workstation, or the owner raises sessions.perWorkstation in hub.yaml and sends /reload`;
    }
    return null;
  }

  sendToSession(sessionId: string, text: string): RegistryResult<SessionRecord> {
    const session = this.registry.sessions.get(sessionId);
    if (this.#designated !== null && session && session.worker !== this.#designated) {
      return {
        ok: false,
        error: `the user designated ${this.#designated} for this message; ${sessionId} runs on ${session.worker}`,
      };
    }
    return this.registry.sendToSession(sessionId, text);
  }

  describe(): string {
    const parts = [describeProjects(this.#projects)];
    if (this.#designated !== null) {
      parts.push(
        `The user designated workstation ${this.#designated} for this message: start and message sessions there only.`,
      );
    }
    return parts.join("\n");
  }
}

export function describeProjects(projects: readonly Project[]): string {
  const lines = projects.map((p) => {
    const details = [
      p.description,
      p.keywords.length > 0 ? `keywords ${p.keywords.join(", ")}` : undefined,
      p.repository ? `repository ${p.repository}` : undefined,
      `in ${p.path}`,
      `on ${p.workstations.join(", ")}`,
      p.baseBranch ? `base branch ${p.baseBranch}` : undefined,
      p.offline === "refuse" ? `only on ${p.workstations[0]}` : undefined,
    ].filter((part) => part !== undefined);
    return `- ${p.name}: ${details.join("; ")}`;
  });
  return ["Projects:", ...(lines.length > 0 ? lines : ["- none declared"])].join("\n");
}
