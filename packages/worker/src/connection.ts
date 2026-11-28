import { type HubCommand, Outbox, parseHubCommand, type WorkerEvent } from "@pi-lot/protocol";
import { log } from "./log.ts";

export const CLOSE_REVOKED = 4403;

export interface HubConnectionOptions {
  url: string;
  code: string;
  hello: (nonce: string) => WorkerEvent<"worker.hello">;
  onCommand: (command: HubCommand) => void;
  onWelcome?: () => void;
}

const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;

export class HubConnection {
  #options: HubConnectionOptions;
  #socket: WebSocket | null = null;
  #outbox = new Outbox();
  #backoff = MIN_BACKOFF_MS;
  #reconnect: ReturnType<typeof setTimeout> | null = null;
  #stopped = false;
  #welcomed = false;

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

  send(event: WorkerEvent): void {
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN || !this.#welcomed) {
      log.warning("hub.send.dropped", { type: event.type, reason: "not connected" });
      return;
    }
    this.#write(socket, event);
  }

  #write(socket: WebSocket, event: WorkerEvent): void {
    socket.send(this.#outbox.encode(event));
    log.debug("hub.send", { type: event.type });
  }

  #connect(): void {
    log.debug("hub.connect", { url: this.#options.url });
    const socket = new WebSocket(this.#options.url);
    this.#socket = socket;
    this.#welcomed = false;
    socket.addEventListener("open", () => {
      this.#outbox = new Outbox();
    });
    socket.addEventListener("message", (message) => {
      const parsed = parseHubCommand(String(message.data));
      if (!parsed.ok) {
        log.warning("hub.command.invalid", { error: parsed.error });
        return;
      }
      const command = parsed.message;
      log.debug("hub.command", { id: parsed.id, seq: parsed.seq, type: command.type });
      if (command.type === "hub.challenge") {
        this.#write(socket, this.#options.hello(command.body.nonce));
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
        this.#welcomed = true;
        this.#backoff = MIN_BACKOFF_MS;
        log.info("hub.connected", { url: this.#options.url, name: command.body.name });
        this.#options.onWelcome?.();
        return;
      }
      if (!this.#welcomed) {
        log.warning("hub.command.before_welcome", { type: command.type });
        return;
      }
      this.#options.onCommand(command);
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
}
