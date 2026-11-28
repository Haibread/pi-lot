import type { ClientOutput, WorkerEvent } from "@pi-lot/protocol";
import type { Agent } from "./agent.ts";
import { log } from "./log.ts";
import type { Registry, SessionRecord } from "./registry.ts";

export interface ClientHandle {
  id: string;
  send: (output: ClientOutput) => void;
}

interface Turn {
  client: ClientHandle;
  text: string;
}

export function untrusted(source: string, text: string): string {
  const escapeMarkup = (value: string) => value.replaceAll("<", "&lt;").replaceAll('"', "&quot;");
  return `<untrusted source="${escapeMarkup(source)}">\n${escapeMarkup(text)}\n</untrusted>`;
}

function sessionName(session: SessionRecord): string {
  return session.label ? `"${session.label}" (${session.sessionId})` : session.sessionId;
}

export class Hub {
  readonly registry: Registry;
  #agent: Agent;
  #clients = new Map<string, ClientHandle>();
  #lastActive: string | null = null;
  #queue: Turn[] = [];
  #busy = false;
  #pending: string[] = [];
  #idle: Promise<void> = Promise.resolve();
  #markIdle: () => void = () => {};

  constructor(options: { registry: Registry; agent: Agent }) {
    this.registry = options.registry;
    this.#agent = options.agent;
  }

  addClient(client: ClientHandle): void {
    this.#clients.set(client.id, client);
  }

  removeClient(id: string): void {
    this.#clients.delete(id);
  }

  submit(client: ClientHandle, text: string): void {
    this.#lastActive = client.id;
    this.#queue.push({ client, text });
    if (this.#busy) {
      client.send({ type: "queued", position: this.#queue.length });
      return;
    }
    void this.#drain();
  }

  idle(): Promise<void> {
    return this.#idle;
  }

  workerEvent(worker: string, event: WorkerEvent): void {
    const session = this.registry.apply(worker, event);
    if (!session) {
      log.debug("worker.event.unmatched", { worker, type: event.type });
      return;
    }
    switch (event.type) {
      case "session.finished":
        this.#notify(`Session ${sessionName(session)} on ${worker} finished.`);
        this.#pending.push(untrusted(`session ${session.sessionId} result`, event.body.excerpt));
        break;
      case "session.error":
        this.#notify(`Session ${sessionName(session)} on ${worker} failed: ${event.body.message}`);
        this.#pending.push(untrusted(`session ${session.sessionId} error`, event.body.message));
        break;
      default:
        break;
    }
  }

  #notify(text: string): void {
    const last = this.#lastActive ? this.#clients.get(this.#lastActive) : undefined;
    const targets = last ? [last] : [...this.#clients.values()];
    for (const client of targets) {
      client.send({ type: "notice", text });
    }
    log.info("notice", { text, clients: targets.length });
  }

  #compose(text: string): string {
    const parts = [`<state>\n${this.registry.describe()}\n</state>`];
    if (this.#pending.length > 0) {
      parts.push(...this.#pending.splice(0));
    }
    parts.push(text);
    return parts.join("\n\n");
  }

  async #drain(): Promise<void> {
    this.#busy = true;
    this.#idle = new Promise((resolve) => {
      this.#markIdle = resolve;
    });
    try {
      let turn = this.#queue.shift();
      while (turn) {
        const started = performance.now();
        try {
          const reply = await this.#agent.ask(this.#compose(turn.text));
          turn.client.send({ type: "reply", text: reply });
          log.info("turn.done", {
            client: turn.client.id,
            ms: Math.round(performance.now() - started),
          });
        } catch (error) {
          log.error("turn.failed", { client: turn.client.id, error });
          turn.client.send({ type: "error", text: "The hub could not answer this message." });
        }
        turn = this.#queue.shift();
      }
    } finally {
      this.#busy = false;
      this.#markIdle();
    }
  }
}
