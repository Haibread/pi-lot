import { randomBytes } from "node:crypto";
import {
  ClientInput,
  type ClientOutput,
  type HubCommand,
  Outbox,
  parseWorkerEvent,
  type WorkerEvent,
} from "@pi-lot/protocol";
import index from "@pi-lot/web/index.html";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { Server, ServerWebSocket } from "bun";
import { z } from "zod";
import type { Auth, AuthResult } from "./auth.ts";
import type { Hub } from "./hub.ts";
import { log } from "./log.ts";
import type { Workstations } from "./workstations.ts";

export const CLOSE_INVALID = 4400;
export const CLOSE_REVOKED = 4403;

type Hello = WorkerEvent<"worker.hello">["body"];

type SocketData =
  | {
      kind: "worker";
      id: string;
      nonce: string;
      name: string | null;
      pending: Hello | null;
      outbox: Outbox;
    }
  | { kind: "client"; id: string };

export interface ServerOptions {
  hub: Hub;
  auth: Auth;
  host: string;
  port: number;
  publicOrigin: string;
  workstations: Workstations;
  development?: boolean;
}

const Credential = z.looseObject({ id: z.string().min(1), type: z.literal("public-key") });
const SetupBody = z.object({ setupToken: z.string().min(1) });
const RegisterBody = SetupBody.extend({ response: Credential });
const LoginBody = z.object({ response: Credential });

// WebSockets are exempt from the same-origin policy, and a cross-site form can still
// POST: without this check, any page open in the user's browser could drive the hub.
export function sameOrigin(request: Request, expected: string): boolean {
  return request.headers.get("origin") === expected;
}

async function readJson<T>(request: Request, schema: z.ZodType<T>): Promise<T | null> {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  return parsed.success ? parsed.data : null;
}

export function startServer(options: ServerOptions): Server<SocketData> {
  const { hub } = options;
  const workerSockets = new Map<string, ServerWebSocket<SocketData>>();
  // Connections from keys waiting for approval stay open, so an approval lets them in at once.
  const pendingSockets = new Map<string, ServerWebSocket<SocketData>>();

  const { auth, publicOrigin, workstations } = options;
  const workerSend = (socket: ServerWebSocket<SocketData>, command: HubCommand) => {
    if (socket.data.kind === "worker") {
      socket.send(socket.data.outbox.encode(command));
    }
  };
  const workstationsOutput = (): ClientOutput => ({
    type: "workstations",
    workstations: workstations
      .list()
      .filter((w) => w.status !== "revoked")
      .map((w) => ({
        publicKey: w.publicKey,
        name: w.name,
        code: w.code,
        role: w.role,
        status: w.status,
        online: w.status === "approved" && hub.registry.workers.get(w.name)?.online === true,
      })),
  });
  const announceWorkstations = () => hub.broadcast(workstationsOutput());
  const acceptWorker = (socket: ServerWebSocket<SocketData>, name: string, hello: Hello) => {
    if (socket.data.kind !== "worker") {
      return;
    }
    const previous = workerSockets.get(name);
    if (previous && previous !== socket) {
      previous.close(4000, "replaced by a newer connection");
    }
    socket.data.name = name;
    socket.data.pending = null;
    pendingSockets.delete(hello.publicKey);
    workerSockets.set(name, socket);
    hub.registry.connectWorker({ ...hello, name }, (command) => workerSend(socket, command));
    workerSend(socket, { type: "hub.welcome", body: { name } });
    announceWorkstations();
    log.info("worker.connected", {
      worker: name,
      piVersion: hello.piVersion,
      sessions: hello.sessions.length,
    });
  };
  const sendClient = (socket: ServerWebSocket<SocketData>, output: ClientOutput) => {
    socket.send(JSON.stringify(output));
  };
  const forbidden = () => new Response("forbidden", { status: 403 });
  const badRequest = () => Response.json({ error: "Unreadable request." }, { status: 400 });
  const signedIn = (result: AuthResult) =>
    result.ok
      ? new Response(null, {
          status: 204,
          headers: { "Set-Cookie": auth.sessionCookie(result.token) },
        })
      : Response.json({ error: result.error }, { status: 401 });
  const post =
    (handler: (request: Request) => Promise<Response>) =>
    (request: Request): Promise<Response> | Response =>
      sameOrigin(request, publicOrigin) ? handler(request) : forbidden();

  workstations.onDecision((workstation, decision) => {
    if (decision === "approve") {
      const waiting = pendingSockets.get(workstation.publicKey);
      if (waiting?.data.kind === "worker" && waiting.data.pending) {
        acceptWorker(waiting, workstation.name, waiting.data.pending);
      }
    } else if (decision === "reject") {
      pendingSockets.get(workstation.publicKey)?.close(CLOSE_REVOKED, "rejected");
    } else {
      workerSockets.get(workstation.name)?.close(CLOSE_REVOKED, "revoked");
    }
    announceWorkstations();
  });

  return Bun.serve<SocketData>({
    hostname: options.host,
    port: options.port,
    development: options.development ?? false,
    routes: {
      "/": index,
      "/health": new Response("ok"),
      "/auth/state": {
        GET: (request: Request) =>
          Response.json({
            registered: auth.registered(),
            authenticated: auth.authenticated(request.headers.get("cookie")),
          }),
      },
      "/auth/register/options": {
        POST: post(async (request) => {
          const body = await readJson(request, SetupBody);
          const options = body ? await auth.registrationOptions(body.setupToken) : null;
          return options
            ? Response.json(options)
            : Response.json({ error: "The setup link is not valid." }, { status: 401 });
        }),
      },
      "/auth/register": {
        POST: post(async (request) => {
          const body = await readJson(request, RegisterBody);
          if (!body) {
            return badRequest();
          }
          return signedIn(
            await auth.register(
              body.setupToken,
              body.response as unknown as RegistrationResponseJSON,
            ),
          );
        }),
      },
      "/auth/login/options": {
        POST: post(async () => Response.json(await auth.loginOptions())),
      },
      "/auth/login": {
        POST: post(async (request) => {
          const body = await readJson(request, LoginBody);
          if (!body) {
            return badRequest();
          }
          return signedIn(await auth.login(body.response as unknown as AuthenticationResponseJSON));
        }),
      },
      "/auth/logout": {
        POST: post(async (request) => {
          auth.logout(request.headers.get("cookie"));
          return new Response(null, {
            status: 204,
            headers: { "Set-Cookie": auth.clearedCookie() },
          });
        }),
      },
    },
    fetch(request, server) {
      const { pathname } = new URL(request.url);
      if (pathname === "/worker") {
        const data: SocketData = {
          kind: "worker",
          id: crypto.randomUUID(),
          nonce: randomBytes(32).toString("base64url"),
          name: null,
          pending: null,
          outbox: new Outbox(),
        };
        return server.upgrade(request, { data })
          ? undefined
          : new Response("upgrade failed", { status: 400 });
      }
      if (pathname === "/client") {
        if (!sameOrigin(request, publicOrigin)) {
          log.warning("client.rejected", {
            reason: "cross-origin",
            origin: request.headers.get("origin"),
          });
          return forbidden();
        }
        if (!auth.authenticated(request.headers.get("cookie"))) {
          log.warning("client.rejected", { reason: "not signed in" });
          return new Response("unauthorized", { status: 401 });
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
        if (socket.data.kind === "worker") {
          workerSend(socket, { type: "hub.challenge", body: { nonce: socket.data.nonce } });
          return;
        }
        const handle = {
          id: socket.data.id,
          send: (output: ClientOutput) => sendClient(socket, output),
        };
        hub.addClient(handle);
        sendClient(socket, workstationsOutput());
        log.info("client.connected", { client: socket.data.id });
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
          } else if (input.data.type === "workstation.decide") {
            const result = workstations.decide(input.data.publicKey, input.data.decision);
            if (!result.ok) {
              handle.send({ type: "error", text: result.error });
            }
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
          if (data.name !== null || data.pending !== null) {
            return;
          }
          const verdict = workstations.check(event.body, data.nonce);
          if (verdict.kind === "refused") {
            log.warning("worker.rejected", { reason: verdict.reason });
            socket.close(CLOSE_INVALID, verdict.reason);
            return;
          }
          if (verdict.kind === "revoked") {
            log.warning("worker.rejected", { reason: "revoked key", name: event.body.name });
            socket.close(CLOSE_REVOKED, "revoked");
            return;
          }
          if (verdict.kind === "pending") {
            pendingSockets.get(event.body.publicKey)?.close(4000, "replaced by a newer connection");
            data.pending = event.body;
            pendingSockets.set(event.body.publicKey, socket);
            workerSend(socket, { type: "hub.pending", body: { code: verdict.code } });
            announceWorkstations();
            return;
          }
          acceptWorker(socket, verdict.workstation.name, event.body);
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
        if (data.pending && pendingSockets.get(data.pending.publicKey) === socket) {
          pendingSockets.delete(data.pending.publicKey);
        }
        if (data.name !== null && workerSockets.get(data.name) === socket) {
          workerSockets.delete(data.name);
          hub.registry.disconnectWorker(data.name);
          announceWorkstations();
          log.warning("worker.disconnected", { worker: data.name, code, reason });
        }
      },
    },
  });
}
