import { randomBytes } from "node:crypto";
import {
  ClientInput,
  type ClientOutput,
  type HubCommand,
  parseWorkerEvent,
  Sha256,
  TERMINAL_INPUTS,
  type TerminalOutput,
  type WorkerEvent,
} from "@pi-lot/protocol";
import { CONTROL_TYPES, encodeEnvelope, type LinkStore } from "@pi-lot/protocol/link";
import { samePiVersion } from "@pi-lot/protocol/pi";
import index from "@pi-lot/web/index.html";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { Server, ServerWebSocket } from "bun";
import { z } from "zod";
import type { Auth, AuthResult, ChangeResult, Refusal } from "./auth.ts";
import type { Conversation } from "./channel.ts";
import { terminalConversation } from "./channels/terminal.ts";
import { webConversation } from "./channels/web.ts";
import { type Hub, queueAlert } from "./hub.ts";
import { log } from "./log.ts";
import { PI_VERSION } from "./pi.ts";
import type { Terminals } from "./terminals.ts";
import type { Workstations } from "./workstations.ts";

export const CLOSE_INVALID = 4400;
export const CLOSE_REVOKED = 4403;
export const CLOSE_SIGNED_OUT = 4401;

type Hello = WorkerEvent<"worker.hello">["body"];

type SocketData =
  | {
      kind: "worker";
      id: string;
      nonce: string;
      name: string | null;
      publicKey: string | null;
      pending: Hello | null;
    }
  | { kind: "client"; id: string; session: string; conversation: Conversation | null }
  | { kind: "terminal"; id: string; terminal: string; conversation: Conversation | null };

export interface ServerOptions {
  hub: Hub;
  auth: Auth;
  host: string;
  port: number;
  publicOrigin: string;
  workstations: Workstations;
  terminals: Terminals;
  link: LinkStore;
  // Filled with what each connected workstation says it still has queued for the hub.
  inboundQueued?: Map<string, number>;
  development?: boolean;
}

const Credential = z.looseObject({ id: z.string().min(1), type: z.literal("public-key") });
const SetupBody = z.object({ setupToken: z.string().min(1) });
const RegisterBody = SetupBody.extend({ response: Credential });
const CredentialBody = z.object({ response: Credential });
// A confirmation may name the proposal it is made for, by its hash.
const Purpose = z.object({ proposal: Sha256.optional() });
const ConfirmBody = CredentialBody.extend(Purpose.shape);
const TerminalBody = z.object({ name: z.string() });

const REFUSAL_STATUS: Record<Refusal, number> = {
  "signed-out": 401,
  unconfirmed: 403,
  invalid: 400,
  last: 409,
  unknown: 404,
};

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
  const clientSockets = new Set<ServerWebSocket<SocketData>>();
  const terminalSockets = new Set<ServerWebSocket<SocketData>>();
  const { auth, publicOrigin, workstations, terminals, link } = options;
  const inboundQueued = options.inboundQueued ?? new Map<string, number>();
  // A request can wait for an enrolled workstation that has not connected since the hub started.
  hub.registry.enrolled = () =>
    workstations
      .list()
      .filter((w) => w.status === "approved")
      .map((w) => w.name);
  // A change to who may reach the hub is proposed by the agent and applied, after the owner's
  // passkey, through the same checks as the routes and the inputs that make it by hand.
  hub.proposals.credentials = {
    pendingWorkstation: (code) => {
      const workstation = workstations
        .list()
        .find((w) => w.status === "pending" && w.code === code);
      return workstation ? { name: workstation.name } : null;
    },
    passkeys: () => auth.passkeyList(),
    terminalRefusal: (name) => terminals.refusal(name),
    acceptWorkstation: (code) => {
      const workstation = workstations
        .list()
        .find((w) => w.status === "pending" && w.code === code);
      if (!workstation) {
        return { ok: false, error: `no workstation waits with code ${code}` };
      }
      const decided = workstations.decide(workstation.publicKey, "approve");
      return decided.ok ? { ok: true, value: null } : decided;
    },
    createTerminal: (conversationId, proposal, name) => {
      const socket = [...clientSockets].find(
        (s) => s.data.kind === "client" && s.data.conversation?.id === conversationId,
      );
      const passkey =
        socket?.data.kind === "client" ? auth.passkeyOfSession(socket.data.session) : null;
      if (!socket || passkey === null) {
        return { ok: false, error: "only a signed-in browser creates a terminal token" };
      }
      const created = terminals.create(name, passkey);
      if (!created.ok) {
        return created;
      }
      sendClient(socket, {
        type: "terminal.created",
        proposal,
        name: created.terminal.name,
        token: created.token,
      });
      return { ok: true, value: null };
    },
    removePasskey: (id) => {
      const removed = auth.removeConfirmedPasskey(id);
      return removed.ok ? { ok: true, value: null } : { ok: false, error: removed.error };
    },
  };
  hub.proposals.passkeyProposals = true;
  const control = (socket: ServerWebSocket<SocketData>, command: HubCommand) => {
    socket.send(encodeEnvelope(command.type, command.body));
  };
  // Commands to a workstation go through its durable queue, keyed by its key so a rename
  // keeps the queue; they are sent now when it is connected, and resent on its next welcome.
  const reliableSender = (name: string, publicKey: string) => (command: HubCommand) => {
    const queued = link.queue(publicKey).enqueue(command.type, command.body);
    if (!queued.ok) {
      log.error("worker.queue_full", { worker: name, type: command.type });
      return false;
    }
    workerSockets.get(name)?.send(queued.envelope);
    announceSoon();
    return true;
  };
  link.onQueueChange = ({ peer, level, size, limit }) => {
    const name = workstations.list().find((w) => w.publicKey === peer)?.name;
    if (name === undefined) {
      return;
    }
    hub.alert(queueAlert(name, level, size, limit));
  };
  const pendingHello = (publicKey: string): Hello | null => {
    const data = pendingSockets.get(publicKey)?.data;
    return data?.kind === "worker" ? data.pending : null;
  };
  const workstationsOutput = (): ClientOutput => ({
    type: "workstations",
    workstations: workstations
      .list()
      .filter((w) => w.status !== "revoked")
      .map((w) => {
        const piVersion =
          (w.status === "approved" ? hub.registry.workers.get(w.name)?.piVersion : undefined) ??
          pendingHello(w.publicKey)?.piVersion ??
          null;
        return {
          publicKey: w.publicKey,
          name: w.name,
          code: w.code,
          role: w.role,
          status: w.status,
          online: w.status === "approved" && hub.registry.workers.get(w.name)?.online === true,
          piVersion,
          piMismatch: piVersion !== null && !samePiVersion(piVersion, PI_VERSION),
          outbound: w.status === "approved" ? link.queue(w.publicKey).size() : null,
          inbound: w.status === "approved" ? (inboundQueued.get(w.publicKey) ?? null) : null,
          grants: w.status === "approved" ? (hub.registry.workers.get(w.name)?.grants ?? []) : [],
        };
      }),
  });
  const announceWorkstations = () => {
    const output = JSON.stringify(workstationsOutput());
    for (const socket of clientSockets) {
      socket.send(output);
    }
  };
  // Queue sizes change with every message: one list per tick, not one per change.
  let announcePending = false;
  const announceSoon = () => {
    if (announcePending) {
      return;
    }
    announcePending = true;
    queueMicrotask(() => {
      announcePending = false;
      announceWorkstations();
    });
  };
  const acceptWorker = (socket: ServerWebSocket<SocketData>, name: string, hello: Hello) => {
    if (socket.data.kind !== "worker") {
      return;
    }
    const previous = workerSockets.get(name);
    if (previous && previous !== socket) {
      workerSockets.delete(name);
      previous.close(4000, "replaced by a newer connection");
    }
    socket.data.name = name;
    socket.data.publicKey = hello.publicKey;
    socket.data.pending = null;
    pendingSockets.delete(hello.publicKey);
    workerSockets.set(name, socket);
    const queue = link.queue(hello.publicKey);
    queue.ack(hello.lastReceived);
    const lost = hub.registry.connectWorker(
      { ...hello, name },
      reliableSender(name, hello.publicKey),
    );
    hub.syncApprovals(name, hello.approvals);
    control(socket, { type: "hub.welcome", body: { name, lastReceived: queue.lastReceived() } });
    const resend = queue.unacknowledged();
    for (const envelope of resend) {
      socket.send(envelope);
    }
    // After the welcome, so an update it pushes goes out behind what was already queued.
    hub.policies.reported(name, hello.policy);
    for (const session of lost) {
      hub.announce(`Session ${session.sessionId} on ${name} is lost: ${name} no longer has it.`);
    }
    if (!samePiVersion(hello.piVersion, PI_VERSION)) {
      log.warning("worker.pi_version_mismatch", {
        worker: name,
        piVersion: hello.piVersion,
        expected: PI_VERSION,
      });
      hub.announce(
        `${name} runs Pi ${hello.piVersion}, the hub is built for Pi ${PI_VERSION}: sessions there may misbehave.`,
      );
    }
    announceWorkstations();
    log.info("worker.connected", {
      worker: name,
      piVersion: hello.piVersion,
      sessions: hello.sessions.length,
      resent: resend.length,
      lost: lost.length,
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
  const changed = (request: Request, result: ChangeResult) => {
    if (!result.ok) {
      return Response.json({ error: result.error }, { status: REFUSAL_STATUS[result.reason] });
    }
    // Removing the passkey that opened this session ends the session too.
    const signedOut = !auth.authenticated(request.headers.get("cookie"));
    return new Response(null, {
      status: 204,
      headers: signedOut ? { "Set-Cookie": auth.clearedCookie() } : {},
    });
  };
  auth.onSessionsEnded(() => {
    for (const socket of clientSockets) {
      if (socket.data.kind === "client" && !auth.sessionValid(socket.data.session)) {
        socket.close(CLOSE_SIGNED_OUT, "signed out");
      }
    }
    // A removed passkey takes its tokens with it, and a recovery all of them.
    for (const socket of terminalSockets) {
      if (socket.data.kind === "terminal" && !terminals.known(socket.data.terminal)) {
        socket.close(CLOSE_REVOKED, "revoked");
      }
    }
  });

  // A revoked token's terminal is disconnected at once, not at its next connection.
  terminals.onRevoked((id) => {
    for (const socket of terminalSockets) {
      if (socket.data.kind === "terminal" && socket.data.terminal === id) {
        socket.close(CLOSE_REVOKED, "revoked");
      }
    }
  });
  const terminalViews = () => {
    const connected = new Set(
      [...terminalSockets].map((socket) =>
        socket.data.kind === "terminal" ? socket.data.terminal : "",
      ),
    );
    return terminals
      .list()
      .map((terminal) => ({ ...terminal, connected: connected.has(terminal.id) }));
  };
  const signedOut = () => Response.json({ error: "Sign in first." }, { status: 401 });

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

  // A terminal follows a session and messages it; every other input is refused here, by code.
  const terminalMessage = (conversation: Conversation, terminal: string, raw: string) => {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      json = undefined;
    }
    const input = ClientInput.safeParse(json);
    if (!input.success) {
      conversation.send({ type: "error", text: "Unreadable message." });
      return;
    }
    if (!TERMINAL_INPUTS.has(input.data.type)) {
      log.warning("terminal.refused", { terminal, type: input.data.type });
      conversation.send({
        type: "error",
        text: `A terminal cannot send ${input.data.type}: use the web interface.`,
      });
      return;
    }
    if (input.data.type === "session.follow") {
      hub.follow(conversation, input.data.sessionId);
    } else if (input.data.type === "session.send") {
      const { sessionId, text, delivery } = input.data;
      hub.sendToSession(conversation, sessionId, text, delivery);
    } else if (input.data.type === "proposal.apply") {
      hub.applyProposal(conversation, { id: input.data.id, hash: input.data.hash });
    }
  };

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
          const body = await readJson(request, CredentialBody);
          if (!body) {
            return badRequest();
          }
          return signedIn(await auth.login(body.response as unknown as AuthenticationResponseJSON));
        }),
      },
      "/auth/confirm/options": {
        POST: post(async (request) => {
          const body = await readJson(request, Purpose);
          if (!body) {
            return badRequest();
          }
          const options = await auth.confirmationOptions(
            request.headers.get("cookie"),
            body.proposal ?? null,
          );
          return options
            ? Response.json(options)
            : Response.json({ error: "Sign in first." }, { status: 401 });
        }),
      },
      "/auth/confirm": {
        POST: post(async (request) => {
          const body = await readJson(request, ConfirmBody);
          if (!body) {
            return badRequest();
          }
          return changed(
            request,
            await auth.confirm(
              request.headers.get("cookie"),
              body.response as unknown as AuthenticationResponseJSON,
              body.proposal ?? null,
            ),
          );
        }),
      },
      "/auth/passkeys": {
        GET: (request: Request) => {
          const passkeys = auth.passkeys(request.headers.get("cookie"));
          return passkeys
            ? Response.json(passkeys)
            : Response.json({ error: "Sign in first." }, { status: 401 });
        },
        POST: post(async (request) => {
          const body = await readJson(request, CredentialBody);
          if (!body) {
            return badRequest();
          }
          return changed(
            request,
            await auth.addPasskey(
              request.headers.get("cookie"),
              body.response as unknown as RegistrationResponseJSON,
            ),
          );
        }),
      },
      "/auth/passkeys/options": {
        POST: post(async (request) => {
          const options = await auth.additionOptions(request.headers.get("cookie"));
          return "challenge" in options ? Response.json(options) : changed(request, options);
        }),
      },
      "/auth/passkeys/:id": {
        DELETE: post(async (request) =>
          changed(
            request,
            auth.removePasskey(
              request.headers.get("cookie"),
              (request as Request & { params: { id: string } }).params.id,
            ),
          ),
        ),
      },
      "/auth/terminals": {
        GET: (request: Request) =>
          auth.authenticated(request.headers.get("cookie"))
            ? Response.json(terminalViews())
            : signedOut(),
        // A token outlives the session that creates it, so creating one takes a fresh passkey
        // confirmation, as adding a passkey does.
        // One confirmation creates one token: the route spends it.
        POST: post(async (request) => {
          const cookie = request.headers.get("cookie");
          const session = auth.sessionId(cookie);
          const passkey = auth.sessionPasskey(cookie);
          if (session === null || passkey === null) {
            return signedOut();
          }
          const body = await readJson(request, TerminalBody);
          if (!body) {
            return badRequest();
          }
          const refused = terminals.refusal(body.name);
          if (refused !== null) {
            return Response.json({ error: refused }, { status: 400 });
          }
          if (!auth.takeConfirmation(session)) {
            return Response.json({ error: "Confirm with a passkey first." }, { status: 403 });
          }
          const created = terminals.create(body.name, passkey);
          if (!created.ok) {
            return Response.json({ error: created.error }, { status: 400 });
          }
          return Response.json(
            { ...created.terminal, connected: false, token: created.token },
            { status: 201, headers: { "Cache-Control": "no-store" } },
          );
        }),
      },
      // Revoking only takes access away, so it needs a session and no confirmation.
      "/auth/terminals/:id": {
        DELETE: post(async (request) => {
          if (!auth.authenticated(request.headers.get("cookie"))) {
            return signedOut();
          }
          const id = (request as Request & { params: { id: string } }).params.id;
          return terminals.revoke(id)
            ? new Response(null, { status: 204 })
            : Response.json({ error: "No such terminal." }, { status: 404 });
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
          publicKey: null,
          pending: null,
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
        const session = auth.sessionId(request.headers.get("cookie"));
        if (session === null) {
          log.warning("client.rejected", { reason: "not signed in" });
          return new Response("unauthorized", { status: 401 });
        }
        const data: SocketData = {
          kind: "client",
          id: crypto.randomUUID(),
          session,
          conversation: null,
        };
        return server.upgrade(request, { data })
          ? undefined
          : new Response("upgrade failed", { status: 400 });
      }
      if (pathname === "/terminal") {
        // The token travels in a header, never in the URL, which proxies and logs keep. A
        // browser cannot set that header on a WebSocket, and its requests carry an Origin: one
        // that does is refused, so no page can open this endpoint.
        if (request.headers.has("origin")) {
          log.warning("terminal.rejected", { reason: "browser origin" });
          return forbidden();
        }
        const terminal = terminals.authenticate(request.headers.get("authorization"));
        if (terminal === null) {
          log.warning("terminal.rejected", { reason: "unknown token" });
          return new Response("unauthorized", { status: 401 });
        }
        const data: SocketData = {
          kind: "terminal",
          id: crypto.randomUUID(),
          terminal: terminal.id,
          conversation: null,
        };
        return server.upgrade(request, { data })
          ? undefined
          : new Response("upgrade failed", { status: 400 });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(socket) {
        if (socket.data.kind === "worker") {
          control(socket, { type: "hub.challenge", body: { nonce: socket.data.nonce } });
          return;
        }
        if (socket.data.kind === "terminal") {
          // A revocation between the upgrade and now found no socket to close.
          if (!terminals.known(socket.data.terminal)) {
            socket.close(CLOSE_REVOKED, "revoked");
            return;
          }
          const conversation = terminalConversation(socket.data.id, (output: TerminalOutput) =>
            socket.send(JSON.stringify(output)),
          );
          socket.data.conversation = conversation;
          terminalSockets.add(socket);
          hub.connect(conversation);
          log.info("terminal.connected", { terminal: socket.data.terminal });
          return;
        }
        const conversation = webConversation(socket.data.id, (output) =>
          sendClient(socket, output),
        );
        socket.data.conversation = conversation;
        clientSockets.add(socket);
        hub.connect(conversation);
        sendClient(socket, workstationsOutput());
        log.info("client.connected", { client: socket.data.id });
      },
      message(socket, message) {
        const raw = typeof message === "string" ? message : message.toString();
        const data = socket.data;
        if (data.kind === "terminal") {
          if (data.conversation) {
            terminalMessage(data.conversation, data.terminal, raw);
          }
          return;
        }
        if (data.kind === "client") {
          const conversation = data.conversation;
          if (!conversation) {
            return;
          }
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
          if (input.data.type === "approval.answer") {
            const { type: _type, ...answer } = input.data;
            hub.answerApproval(conversation, answer);
          } else if (input.data.type === "approval.revoke") {
            const { publicKey, ruleId, sessionId } = input.data;
            const workstation = workstations
              .list()
              .find((w) => w.publicKey === publicKey && w.status === "approved");
            if (workstation) {
              hub.revokeGrant(conversation, workstation.name, { ruleId, sessionId });
            } else {
              conversation.send({ type: "error", text: "No such workstation." });
            }
          } else if (input.data.type === "workstation.decide") {
            const result = workstations.decide(input.data.publicKey, input.data.decision);
            if (!result.ok) {
              conversation.send({ type: "error", text: result.error });
            }
          } else if (input.data.type === "session.send") {
            const { sessionId, text, delivery } = input.data;
            hub.sendToSession(conversation, sessionId, text, delivery);
          } else if (input.data.type === "session.abort") {
            const result = hub.registry.abortSession(input.data.sessionId);
            if (!result.ok) {
              conversation.send({ type: "error", text: result.error });
            }
          } else if (input.data.type === "feedback") {
            const { id, rating, comment } = input.data;
            hub.rate(
              conversation,
              id,
              rating === null ? null : { rating, comment: comment ?? null },
            );
          } else if (input.data.type === "session.follow") {
            hub.follow(conversation, input.data.sessionId);
          } else if (input.data.type === "policy.approve") {
            // A loosening spends a passkey assertion made for it.
            if (auth.takeConfirmation(data.session)) {
              const { workstation, from, to } = input.data;
              hub.approvePolicy(conversation, workstation, { workstation, from, to });
            } else {
              conversation.send({
                type: "error",
                text: "Confirm with your passkey to loosen a workstation's policy.",
              });
            }
          } else if (input.data.type === "waiting.cancel") {
            hub.cancelWaiting(conversation, input.data.id);
          } else if (input.data.type === "proposal.apply") {
            const session = data.session;
            const { id, hash } = input.data;
            // The hub calls it only once the hash names the pending proposal: an assertion made
            // for another proposal is refused.
            hub.applyProposal(conversation, { id, hash }, () =>
              auth.takeConfirmation(session, hash),
            );
          } else {
            hub.receive(conversation, {
              channel: "web",
              user: "owner",
              text: input.data.text,
              attachments: [],
            });
          }
          return;
        }
        const parsed = parseWorkerEvent(raw);
        if (!parsed.ok) {
          log.warning("worker.event.invalid", { worker: data.name, error: parsed.error });
          if (data.name === null && data.pending === null) {
            socket.close(CLOSE_INVALID, "unreadable hello");
          }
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
            control(socket, { type: "hub.pending", body: { code: verdict.code } });
            announceWorkstations();
            return;
          }
          acceptWorker(socket, verdict.workstation.name, event.body);
          return;
        }
        if (data.name === null || data.publicKey === null) {
          log.warning("worker.event.before_hello", { type: event.type });
          return;
        }
        const queue = link.queue(data.publicKey);
        if (event.type === "link.ack") {
          queue.ack(event.body.seq);
          announceSoon();
          return;
        }
        if (event.type === "link.status") {
          inboundQueued.set(data.publicKey, event.body.queued);
          announceSoon();
          return;
        }
        if (CONTROL_TYPES.has(event.type)) {
          return;
        }
        log.debug("worker.event", {
          worker: data.name,
          id: parsed.id,
          seq: parsed.seq,
          type: event.type,
        });
        // Handled, then recorded, then acknowledged: a duplicate is acknowledged again only.
        if (queue.isNew(parsed.seq)) {
          hub.workerEvent(data.name, event);
          queue.markReceived(parsed.seq);
          if (event.type === "approval.grants") {
            announceWorkstations();
          }
        }
        control(socket, { type: "link.ack", body: { seq: parsed.seq } });
      },
      close(socket, code, reason) {
        const data = socket.data;
        if (data.kind === "terminal") {
          terminalSockets.delete(socket);
          if (data.conversation) {
            hub.disconnect(data.conversation.id);
          }
          log.info("terminal.disconnected", { terminal: data.terminal, code });
          return;
        }
        if (data.kind === "client") {
          clientSockets.delete(socket);
          if (data.conversation) {
            hub.disconnect(data.conversation.id);
          }
          log.info("client.disconnected", { client: data.id });
          return;
        }
        if (data.pending && pendingSockets.get(data.pending.publicKey) === socket) {
          pendingSockets.delete(data.pending.publicKey);
        }
        if (data.name !== null && workerSockets.get(data.name) === socket) {
          workerSockets.delete(data.name);
          if (data.publicKey !== null) {
            inboundQueued.delete(data.publicKey);
          }
          hub.registry.disconnectWorker(data.name);
          announceWorkstations();
          if (code !== CLOSE_REVOKED) {
            hub.announce(`${data.name} went offline.`);
          }
          log.warning("worker.disconnected", { worker: data.name, code, reason });
        }
      },
    },
  });
}
