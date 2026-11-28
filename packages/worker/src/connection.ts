import { type HubCommand, parseHubCommand, type WorkerEvent } from "@pi-lot/protocol";
import { CONTROL_TYPES, type DurableQueue, encodeEnvelope } from "@pi-lot/protocol/link";
import { log } from "./log.ts";

export const CLOSE_REVOKED = 4403;

export interface HubConnectionOptions {
  url: string;
  code: string;
  queue: DurableQueue;
  hello: (nonce: string, lastReceived: number) => WorkerEvent<"worker.hello">;
  onCommand: (command: HubCommand) => Promise<void> | void;
  onWelcome?: () => void;
}

const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;

// The worker's end of the link. Events go through a durable queue: written before they are
// sent, resent after a reconnect until the hub acknowledges them. Commands from the hub are
// handled one at a time, recorded, then acknowledged; a command seen before is acknowledged
// again and not handled twice.
export class HubConnection {
  #options: HubConnectionOptions;
  #socket: WebSocket | null = null;
  #backoff = MIN_BACKOFF_MS;
  #reconnect: ReturnType<typeof setTimeout> | null = null;
  #stopped = false;
  #welcomed = false;
  #inbound: Promise<void> = Promise.resolve();

  constructor(options: HubConnectionOptions) {
    this.#options = options;
  }

  get connected(): boolean {
    return this.#welcomed;
  }

  start(): void {
    this.#stopped = false;
    this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#reconnect) {
      clearTimeout(this.#reconnect);
    }
    this.#socket?.close(1000, "worker shutting down");
  }

  idle(): Promise<void> {
    return this.#inbound;
  }

  // Queues the event and sends it now when the hub is reachable. False when the queue is full.
  send(event: WorkerEvent): boolean {
    const queued = this.#options.queue.enqueue(event.type, event.body);
    if (!queued.ok) {
      log.error("hub.queue_full", { type: event.type, size: this.#options.queue.size() });
      return false;
    }
    if (this.#socket && this.#welcomed) {
      this.#socket.send(queued.envelope);
    }
    log.debug("hub.send", { type: event.type, seq: queued.seq, sent: this.#welcomed });
    return true;
  }

  #control(socket: WebSocket, event: WorkerEvent): void {
    socket.send(encodeEnvelope(event.type, event.body));
  }

  #connect(): void {
    log.debug("hub.connect", { url: this.#options.url });
    const socket = new WebSocket(this.#options.url);
    this.#socket = socket;
    this.#welcomed = false;
    socket.addEventListener("message", (message) => {
      const parsed = parseHubCommand(String(message.data));
      if (!parsed.ok) {
        log.warning("hub.command.invalid", { error: parsed.error });
        return;
      }
      const command = parsed.message;
      log.debug("hub.command", { id: parsed.id, seq: parsed.seq, type: command.type });
      if (command.type === "hub.challenge") {
        const lastReceived = this.#options.queue.lastReceived();
        this.#control(socket, this.#options.hello(command.body.nonce, lastReceived));
        return;
      }
      if (command.type === "hub.pending") {
        log.warning("hub.enrolment_pending", {
          code: command.body.code,
          message: "Approve this workstation in the hub's web interface after checking the code.",
        });
        return;
      }
      if (command.type === "hub.welcome") {
        this.#welcome(socket, command.body);
        return;
      }
      if (!this.#welcomed) {
        log.warning("hub.command.before_welcome", { type: command.type });
        return;
      }
      if (command.type === "link.ack") {
        this.#options.queue.ack(command.body.seq);
        this.#reportQueue(socket);
        return;
      }
      if (!CONTROL_TYPES.has(command.type)) {
        const seq = parsed.seq;
        this.#inbound = this.#inbound.then(() => this.#handle(socket, seq, command));
      }
    });
    socket.addEventListener("close", (event) => {
      this.#socket = null;
      this.#welcomed = false;
      if (this.#stopped) {
        return;
      }
      const delay = this.#backoff * (0.5 + Math.random());
      this.#backoff = Math.min(this.#backoff * 2, MAX_BACKOFF_MS);
      if (event.code === CLOSE_REVOKED) {
        log.error("hub.revoked", {
          code: this.#options.code,
          message: "The hub refused this workstation's key.",
        });
      } else {
        log.warning("hub.disconnected", {
          code: event.code,
          reason: event.reason,
          retryInMs: delay,
        });
      }
      this.#reconnect = setTimeout(() => this.#connect(), delay);
    });
  }

  #welcome(socket: WebSocket, body: { name: string; lastReceived: number }): void {
    const { queue } = this.#options;
    queue.ack(body.lastReceived);
    this.#welcomed = true;
    this.#backoff = MIN_BACKOFF_MS;
    const resend = queue.unacknowledged();
    for (const envelope of resend) {
      socket.send(envelope);
    }
    this.#reportQueue(socket);
    log.info("hub.connected", { url: this.#options.url, name: body.name, resent: resend.length });
    this.#options.onWelcome?.();
  }

  // Tells the hub how many events still wait for its acknowledgement, so it can show it.
  #reportQueue(socket: WebSocket): void {
    this.#control(socket, {
      type: "link.status",
      body: { queued: this.#options.queue.size() },
    });
  }

  async #handle(socket: WebSocket, seq: number, command: HubCommand): Promise<void> {
    const { queue } = this.#options;
    if (queue.isNew(seq)) {
      try {
        await this.#options.onCommand(command);
      } catch (error) {
        log.error("command.failed", { type: command.type, seq, error });
      }
      queue.markReceived(seq);
    } else {
      log.debug("hub.command.duplicate", { seq, type: command.type });
    }
    if (socket.readyState === WebSocket.OPEN) {
      this.#control(socket, { type: "link.ack", body: { seq } });
    }
  }
}
