import type { ApprovalAnswer, ApprovalRequest, ClientOutput, WorkerEvent } from "@pi-lot/protocol";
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

interface PendingApproval {
  request: ApprovalRequest;
  worker: string;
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
  #approvals = new Map<string, PendingApproval>();
  #idle: Promise<void> = Promise.resolve();
  #markIdle: () => void = () => {};

  constructor(options: { registry: Registry; agent: Agent }) {
    this.registry = options.registry;
    this.#agent = options.agent;
  }

  addClient(client: ClientHandle): void {
    this.#clients.set(client.id, client);
    for (const { request, worker } of this.#approvals.values()) {
      client.send({ type: "approval", approval: { ...request, workstation: worker } });
    }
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

  // Approval answers go from the client straight to the workstation: the hub's LLM never
  // sees them and has no tool that could produce one.
  answerApproval(client: ClientHandle, answer: ApprovalAnswer): void {
    const pending = this.#approvals.get(answer.requestId);
    if (!pending) {
      client.send({ type: "error", text: `Approval ${answer.requestId} is no longer pending.` });
      return;
    }
    if (pending.request.commandHash !== answer.commandHash) {
      log.warning("approval.answer.hash_mismatch", { requestId: answer.requestId });
      client.send({
        type: "error",
        text: `Approval ${answer.requestId} does not match its command.`,
      });
      return;
    }
    const worker = this.registry.workers.get(pending.worker);
    if (!worker?.online) {
      client.send({ type: "error", text: `${pending.worker} is offline; the approval waits.` });
      return;
    }
    worker.send({ type: "approval.answer", body: answer });
    log.info("approval.answer.sent", {
      requestId: answer.requestId,
      worker: pending.worker,
      decision: answer.decision,
      scope: answer.scope,
    });
  }

  workerEvent(worker: string, event: WorkerEvent): void {
    if (event.type === "approval.requested") {
      this.#approvalRequested(worker, event.body);
      return;
    }
    if (event.type === "approval.resolved") {
      this.#approvalResolved(worker, event.body);
      return;
    }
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
      case "session.interrupted":
        this.#notify(
          `Session ${sessionName(session)} on ${worker} was interrupted: ${event.body.reason}.`,
        );
        this.#pending.push(
          untrusted(`session ${session.sessionId} interrupted`, event.body.reason),
        );
        break;
      case "session.error":
        this.#notify(`Session ${sessionName(session)} on ${worker} failed: ${event.body.message}`);
        this.#pending.push(untrusted(`session ${session.sessionId} error`, event.body.message));
        break;
      default:
        break;
    }
  }

  #approvalRequested(worker: string, request: ApprovalRequest): void {
    if (this.#approvals.has(request.requestId)) {
      return;
    }
    this.#approvals.set(request.requestId, { request, worker });
    this.broadcast({ type: "approval", approval: { ...request, workstation: worker } });
    this.#notify(
      `Approval needed: ${request.sessionId} on ${worker}, ${request.rule.description} (${request.requestId}).`,
    );
  }

  // A worker's hello lists the requests it still holds. The hub adds the ones it lost in a
  // restart, and drops the ones the worker no longer has (it restarted too, or the resolution
  // was never delivered).
  syncApprovals(worker: string, requests: ApprovalRequest[]): void {
    const held = new Set(requests.map((request) => request.requestId));
    for (const [requestId, pending] of [...this.#approvals]) {
      if (pending.worker === worker && !held.has(requestId)) {
        this.#approvals.delete(requestId);
        this.broadcast({ type: "approval.resolved", requestId, outcome: "interrupted" });
      }
    }
    for (const request of requests) {
      if (!this.#approvals.has(request.requestId)) {
        this.#approvalRequested(worker, request);
      }
    }
  }

  #approvalResolved(worker: string, body: WorkerEvent<"approval.resolved">["body"]): void {
    const pending = this.#approvals.get(body.requestId);
    if (!pending || pending.worker !== worker) {
      return;
    }
    this.#approvals.delete(body.requestId);
    this.broadcast({
      type: "approval.resolved",
      requestId: body.requestId,
      outcome: body.outcome,
    });
  }

  broadcast(output: ClientOutput): void {
    for (const client of this.#clients.values()) {
      client.send(output);
    }
  }

  #describeApprovals(): string {
    const lines = [...this.#approvals.values()].map(
      ({ request, worker }) =>
        `- ${request.requestId} for ${request.sessionId} on ${worker}: ${request.rule.description}`,
    );
    return ["Approvals waiting for the user:", ...(lines.length > 0 ? lines : ["- none"])].join(
      "\n",
    );
  }

  // A one-line notice from the hub's code, never from the LLM.
  announce(text: string): void {
    this.#notify(text);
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
    const parts = [`<state>\n${this.registry.describe()}\n${this.#describeApprovals()}\n</state>`];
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
