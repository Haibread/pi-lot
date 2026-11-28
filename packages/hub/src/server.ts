import { createHash, timingSafeEqual } from "node:crypto";
import { ClientInput, type ClientOutput, Outbox, parseWorkerEvent } from "@pi-lot/protocol";
import index from "@pi-lot/web/index.html";
import type { Server, ServerWebSocket } from "bun";
import type { Hub } from "./hub.ts";
import { log } from "./log.ts";

type SocketData =
  | { kind: "worker"; id: string; name: string | null; outbox: Outbox }
  | { kind: "client"; id: string };

export interface ServerOptions {
  hub: Hub;
  host: string;
  port: number;
  workerToken: string;
  development?: boolean;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function tokenMatches(header: string | null, expected: string): boolean {
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  return timingSafeEqual(digest(presented), digest(expected));
}

// WebSockets are exempt from the same-origin policy: without this check, any page
// open in the user's browser could connect to the hub on 127.0.0.1 and drive it.
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) {
    return false;
  }
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

export function startServer(options: ServerOptions): Server<SocketData> {
  const { hub } = options;
  const workerSockets = new Map<string, ServerWebSocket<SocketData>>();

  const sendClient = (socket: ServerWebSocket<SocketData>, output: ClientOutput) => {
    socket.send(JSON.stringify(output));
  };

  return Bun.serve<SocketData>({
    hostname: options.host,
    port: options.port,
    development: options.development ?? false,
    routes: {
      "/": index,
      "/health": new Response("ok"),
    },
    fetch(request, server) {
      const { pathname } = new URL(request.url);
      if (pathname === "/worker") {
        if (!tokenMatches(request.headers.get("authorization"), options.workerToken)) {
          log.warning("worker.rejected", { reason: "bad token" });
          return new Response("unauthorized", { status: 401 });
        }
        const data: SocketData = {
          kind: "worker",
          id: crypto.randomUUID(),
          name: null,
          outbox: new Outbox(),
        };
        return server.upgrade(request, { data })
          ? undefined
          : new Response("upgrade failed", { status: 400 });
      }
      if (pathname === "/client") {
        if (!sameOrigin(request)) {
          log.warning("client.rejected", {
            reason: "cross-origin",
            origin: request.headers.get("origin"),
          });
          return new Response("forbidden", { status: 403 });
        }
        const data: SocketData = { kind: "client", id: crypto.randomUUID() };
        return server.upgrade(request, { data })
          ? undefined
          : new Response("upgrade failed", { status: 400 });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(socket) {
        if (socket.data.kind === "client") {
          const handle = {
            id: socket.data.id,
            send: (output: ClientOutput) => sendClient(socket, output),
          };
          hub.addClient(handle);
          log.info("client.connected", { client: socket.data.id });
        }
      },
      message(socket, message) {
        const raw = typeof message === "string" ? message : message.toString();
        const data = socket.data;
        if (data.kind === "client") {
          let json: unknown;
          try {
            json = JSON.parse(raw);
          } catch {
            json = undefined;
          }
          const input = ClientInput.safeParse(json);
          if (!input.success) {
            sendClient(socket, { type: "error", text: "Unreadable message." });
            return;
          }
          const handle = {
            id: data.id,
            send: (output: ClientOutput) => sendClient(socket, output),
          };
          if (input.data.type === "approval.answer") {
            const { type: _type, ...answer } = input.data;
            hub.answerApproval(handle, answer);
          } else {
            hub.submit(handle, input.data.text);
          }
          return;
        }
        const parsed = parseWorkerEvent(raw);
        if (!parsed.ok) {
          log.warning("worker.event.invalid", { worker: data.name, error: parsed.error });
          return;
        }
        const event = parsed.message;
        if (event.type === "worker.hello") {
          const previous = workerSockets.get(event.body.name);
          if (previous && previous !== socket) {
            previous.close(4000, "replaced by a newer connection");
          }
          data.name = event.body.name;
          workerSockets.set(event.body.name, socket);
          hub.registry.connectWorker(event.body, (command) =>
            socket.send(data.outbox.encode(command)),
          );
          log.info("worker.connected", {
            worker: event.body.name,
            piVersion: event.body.piVersion,
            sessions: event.body.sessions.length,
          });
          return;
        }
        if (data.name === null) {
          log.warning("worker.event.before_hello", { type: event.type });
          return;
        }
        log.debug("worker.event", {
          worker: data.name,
          id: parsed.id,
          seq: parsed.seq,
          type: event.type,
        });
        hub.workerEvent(data.name, event);
      },
      close(socket, code, reason) {
        const data = socket.data;
        if (data.kind === "client") {
          hub.removeClient(data.id);
          log.info("client.disconnected", { client: data.id });
          return;
        }
        if (data.name !== null && workerSockets.get(data.name) === socket) {
          workerSockets.delete(data.name);
          hub.registry.disconnectWorker(data.name);
          log.warning("worker.disconnected", { worker: data.name, code, reason });
        }
      },
    },
  });
}
