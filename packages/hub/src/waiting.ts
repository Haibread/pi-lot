// Requests to start a session in the background on a workstation that is offline. The hub's
// code keeps them in its store, starts each one when a workstation it names is back, and drops
// it once it has waited the time hub.yaml allows.
import type { ClientWaiting } from "@pi-lot/protocol";
import type { RegistryResult } from "./registry.ts";

export interface WaitingRequest {
  id: string;
  createdAt: number;
  // Any of these, the first online one first.
  workstations: string[];
  // A project's request starts in the project's directory as hub.yaml declares it at launch.
  project: string | null;
  cwd: string | null;
  prompt: string;
  label: string | null;
  readOnly: boolean;
  // The conversation the owner asked from, which gets the session's place once it starts.
  conversation: string | null;
}

export interface WaitingPersistence {
  waiting(): WaitingRequest[];
  addWaiting(request: WaitingRequest): void;
  removeWaiting(id: string): void;
}

export const DEFAULT_WAIT_HOURS = 24;
export const MAX_WAIT_HOURS = 720;
export const MAX_WAITING = 20;

const HOUR_MS = 3_600_000;

export function waitingTitle(request: WaitingRequest): string {
  const firstLine = request.prompt.trim().split("\n")[0] ?? "";
  const title = request.label ?? (firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine);
  return `"${title}" (${request.id})`;
}

export class WaitingRequests {
  readonly #requests = new Map<string, WaitingRequest>();
  // Why a request whose workstation is back does not start yet; in memory, refreshed at each try.
  readonly #held = new Map<string, string>();
  readonly #persistence: WaitingPersistence | undefined;
  readonly #newId: () => string;
  readonly #now: () => number;
  readonly #listeners: Array<() => void> = [];
  #hours: number;

  constructor(
    options: {
      persistence?: WaitingPersistence;
      newId?: () => string;
      now?: () => number;
      hours?: number;
    } = {},
  ) {
    this.#persistence = options.persistence;
    this.#newId = options.newId ?? (() => `w-${crypto.randomUUID().slice(0, 8)}`);
    this.#now = options.now ?? Date.now;
    this.#hours = options.hours ?? DEFAULT_WAIT_HOURS;
    for (const request of this.#persistence?.waiting() ?? []) {
      this.#requests.set(request.id, request);
    }
  }

  get hours(): number {
    return this.#hours;
  }

  // Applies to the requests already waiting too: their expiry counts from when they were made.
  configure(hours: number): void {
    this.#hours = hours;
    this.#changed();
  }

  onChange(listener: () => void): void {
    this.#listeners.push(listener);
  }

  list(): WaitingRequest[] {
    return [...this.#requests.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): WaitingRequest | undefined {
    return this.#requests.get(id);
  }

  expiresAt(request: WaitingRequest): number {
    return request.createdAt + this.#hours * HOUR_MS;
  }

  expired(): WaitingRequest[] {
    const now = this.#now();
    return this.list().filter((request) => this.expiresAt(request) <= now);
  }

  held(id: string): string | null {
    return this.#held.get(id) ?? null;
  }

  // Returns true when the reason is new, so the owner is told once per reason.
  hold(id: string, reason: string | null): boolean {
    if ((this.#held.get(id) ?? null) === reason) {
      return false;
    }
    if (reason === null) {
      this.#held.delete(id);
    } else {
      this.#held.set(id, reason);
    }
    this.#changed();
    return true;
  }

  // A cancelled request put back as it was, by the undo of its cancellation: it keeps its id
  // and expires when it would have.
  restore(request: WaitingRequest): RegistryResult<WaitingRequest> {
    if (this.#requests.has(request.id)) {
      return { ok: false, error: `request ${request.id} is already waiting` };
    }
    if (this.#requests.size >= MAX_WAITING) {
      return { ok: false, error: `${MAX_WAITING} requests already wait for a workstation` };
    }
    this.#requests.set(request.id, request);
    this.#persistence?.addWaiting(request);
    this.#changed();
    return { ok: true, value: request };
  }

  add(request: Omit<WaitingRequest, "id" | "createdAt">): RegistryResult<WaitingRequest> {
    if (this.#requests.size >= MAX_WAITING) {
      return {
        ok: false,
        error: `${MAX_WAITING} requests already wait for a workstation: the owner cancels one from the web interface, or one starts or expires`,
      };
    }
    const waiting: WaitingRequest = { ...request, id: this.#newId(), createdAt: this.#now() };
    this.#requests.set(waiting.id, waiting);
    this.#persistence?.addWaiting(waiting);
    this.#changed();
    return { ok: true, value: waiting };
  }

  remove(id: string): WaitingRequest | undefined {
    const request = this.#requests.get(id);
    if (!request) {
      return undefined;
    }
    this.#requests.delete(id);
    this.#held.delete(id);
    this.#persistence?.removeWaiting(id);
    this.#changed();
    return request;
  }

  summaries(): ClientWaiting[] {
    return this.list().map((request) => ({
      id: request.id,
      workstations: request.workstations,
      project: request.project,
      cwd: request.cwd,
      label: request.label,
      prompt: request.prompt,
      createdAt: request.createdAt,
      expiresAt: this.expiresAt(request),
      held: this.held(request.id),
    }));
  }

  describe(): string {
    const lines = this.list().map((request) => {
      const held = this.#held.get(request.id);
      return `- ${waitingTitle(request)} for ${request.workstations.join(" or ")}${request.project === null ? ` in ${request.cwd}` : `, project ${request.project}`}, until ${new Date(this.expiresAt(request)).toISOString()}${held ? `; held: ${held}` : ""}`;
    });
    return [
      "Requests waiting for a workstation (the hub's code starts each when one is back):",
      ...(lines.length > 0 ? lines : ["- none"]),
    ].join("\n");
  }

  #changed(): void {
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
