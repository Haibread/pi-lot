import { createHash, timingSafeEqual } from "node:crypto";
import { ClientInput, type ClientOutput, Outbox, parseWorkerEvent } from "@pi-lot/protocol";
import index from "@pi-lot/web/index.html";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { Server, ServerWebSocket } from "bun";
import { z } from "zod";
import type { Auth, AuthResult } from "./auth.ts";
import type { Hub } from "./hub.ts";
import { log } from "./log.ts";

type SocketData =
  | { kind: "worker"; id: string; name: string | null; outbox: Outbox }
  | { kind: "client"; id: string };

export interface ServerOptions {
  hub: Hub;
  auth: Auth;
  host: string;
  port: number;
  publicOrigin: string;
  workerToken: string;
  development?: boolean;
}

const Credential = z.looseObject({ id: z.string().min(1), type: z.literal("public-key") });
const SetupBody = z.object({ setupToken: z.string().min(1) });
const RegisterBody = SetupBody.extend({ response: Credential });
const LoginBody = z.object({ response: Credential });

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function tokenMatches(header: string | null, expected: string): boolean {
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  return timingSafeEqual(digest(presented), digest(expected));
}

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

  const { auth, publicOrigin } = options;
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
