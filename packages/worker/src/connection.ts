import { type HubCommand, Outbox, parseHubCommand, type WorkerEvent } from "@pi-lot/protocol";
import { log } from "./log.ts";

export interface HubConnectionOptions {
  url: string;
  token: string;
  hello: () => WorkerEvent<"worker.hello">;
  onCommand: (command: HubCommand) => void;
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

  constructor(options: HubConnectionOptions) {
    this.#options = options;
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
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      log.warning("hub.send.dropped", { type: event.type, reason: "not connected" });
      return;
    }
    socket.send(this.#outbox.encode(event));
    log.debug("hub.send", { type: event.type });
  }

  #connect(): void {
    log.debug("hub.connect", { url: this.#options.url });
    const socket = new WebSocket(this.#options.url, {
      headers: { Authorization: `Bearer ${this.#options.token}` },
    });
    this.#socket = socket;
    socket.addEventListener("open", () => {
      this.#backoff = MIN_BACKOFF_MS;
      this.#outbox = new Outbox();
      log.info("hub.connected", { url: this.#options.url });
      this.send(this.#options.hello());
    });
    socket.addEventListener("message", (message) => {
      const parsed = parseHubCommand(String(message.data));
      if (!parsed.ok) {
        log.warning("hub.command.invalid", { error: parsed.error });
        return;
      }
      log.debug("hub.command", { id: parsed.id, seq: parsed.seq, type: parsed.message.type });
      this.#options.onCommand(parsed.message);
    });
    socket.addEventListener("close", (event) => {
      this.#socket = null;
      if (this.#stopped) {
        return;
      }
      const delay = this.#backoff * (0.5 + Math.random());
      this.#backoff = Math.min(this.#backoff * 2, MAX_BACKOFF_MS);
      log.warning("hub.disconnected", { code: event.code, reason: event.reason, retryInMs: delay });
      this.#reconnect = setTimeout(() => this.#connect(), delay);
    });
  }
}
