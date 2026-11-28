import { Budget } from "./budget.ts";
import type { Registry, RegistryResult, SessionRecord } from "./registry.ts";
import type { Project } from "./settings.ts";

export interface CreateRequest {
  project?: string | undefined;
  workstation?: string | undefined;
  cwd?: string | undefined;
  prompt: string;
  label?: string | undefined;
  readOnly?: boolean;
}

export interface Started {
  session: SessionRecord;
  // Preferred workstations of the project passed over because they were offline.
  skipped: string[];
}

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
  #projects: Project[];
  #designated: string | null = null;
  // Called with each session the hub's tools start.
  started: (session: SessionRecord) => void = () => {};

  constructor(registry: Registry, projects: Project[] = [], budget = new Budget()) {
    this.registry = registry;
    this.#projects = projects;
    this.budget = budget;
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

  createSession(request: CreateRequest): RegistryResult<Started> {
    const overBudget = this.budget.refusal();
    if (overBudget !== null) {
      return { ok: false, error: overBudget };
    }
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
    let project: Project | undefined;
    let cwd = request.cwd;
    let workstation = request.workstation ?? this.#designated ?? undefined;
    let skipped: string[] = [];
    if (request.project !== undefined) {
      project = this.#projects.find((p) => p.name === request.project);
      if (!project) {
        return { ok: false, error: `unknown project ${request.project}` };
      }
      cwd = project.path;
      if (workstation === undefined) {
        const picked = this.#pick(project);
        if (!picked.ok) {
          return picked;
        }
        ({ workstation, skipped } = picked.value);
      }
    }
    if (cwd === undefined) {
      return { ok: false, error: "give a project, or a workstation and a cwd" };
    }
    if (workstation === undefined) {
      return { ok: false, error: "give a workstation with the cwd" };
    }
    const overLimit = this.#sessionRefusal(workstation);
    if (overLimit !== null) {
      return { ok: false, error: overLimit };
    }
    const result = this.registry.createSession({
      worker: workstation,
      cwd,
      prompt: request.prompt,
      label: request.label ?? project?.name,
      readOnly: request.readOnly === true,
      baseBranch: project?.baseBranch,
    });
    if (!result.ok) {
      return result;
    }
    this.started(result.value);
    return { ok: true, value: { session: result.value, skipped } };
  }

  // The reason a session may not start on this workstation, written for the hub's LLM to relay.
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

  #pick(project: Project): RegistryResult<{ workstation: string; skipped: string[] }> {
    const [first = ""] = project.workstations;
    if (project.offline === "refuse") {
      return { ok: true, value: { workstation: first, skipped: [] } };
    }
    const online = project.workstations.findIndex(
      (name) => this.registry.workers.get(name)?.online === true,
    );
    if (online === -1) {
      return {
        ok: false,
        error: `no workstation of project ${project.name} is online (${project.workstations.join(", ")})`,
      };
    }
    return {
      ok: true,
      value: {
        workstation: project.workstations[online] ?? first,
        skipped: project.workstations.slice(0, online),
      },
    };
  }

  describe(): string {
    const lines = this.#projects.map((p) => {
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
    const parts = ["Projects:", ...(lines.length > 0 ? lines : ["- none declared"])];
    if (this.#designated !== null) {
      parts.push(
        `The user designated workstation ${this.#designated} for this message: start and message sessions there only.`,
      );
    }
    return parts.join("\n");
  }
}
