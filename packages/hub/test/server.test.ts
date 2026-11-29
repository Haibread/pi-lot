import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  applyActivity,
  type ClientActivity,
  ClientInput,
  type ClientOutput,
  type TerminalOutput,
  type WorkerEvent,
} from "@pi-lot/protocol";
import { DEFAULT_QUEUE_LIMIT } from "@pi-lot/protocol/link";
import { loadIdentity, Worker } from "@pi-lot/worker";
import { Auth } from "../src/auth.ts";
import { Hub } from "../src/hub.ts";
import { CLOSE_INVALID, CLOSE_REVOKED, CLOSE_SIGNED_OUT, startServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { Terminals } from "../src/terminals.ts";
import { Workstations } from "../src/workstations.ts";
import { SoftPasskey } from "./authenticator.ts";
import { Registry, scriptedAgent, sequentialIds } from "./support.ts";

const FAKE_PI = join(import.meta.dir, "..", "..", "worker", "test", "fixtures", "fake-pi.ts");

const DOCKER_RULE = { id: "docker", command: "docker", description: "run docker" };

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  return port;
}

// A hub without authentication is opened on 127.0.0.1, the address the tests connect to: its
// Host check refuses any other.
async function startHub(options: { devNoAuth?: boolean } = {}) {
  const registry = new Registry({ newId: sequentialIds() });
  const scripted = await scriptedAgent(registry);
  const store = new Store(":memory:");
  let hub = new Hub({
    registry: scripted.registry,
    agent: scripted.agent,
  });
  const port = freePort();
  const origin = `http://${options.devNoAuth ? "127.0.0.1" : "localhost"}:${port}`;
  const auth = new Auth({ store, origin, rpID: "localhost" });
  const workstations = new Workstations(store);
  const terminals = new Terminals({ store });
  const serve = () =>
    startServer({
      hub,
      auth,
      host: "127.0.0.1",
      port,
      publicOrigin: origin,
      workstations,
      terminals,
      link: store.link,
      devNoAuth: options.devNoAuth ?? false,
    });
  let server = serve();
  cleanups.push(() => {
    server.stop(true);
    store.close();
  });
  const stopServer = () => server.stop(true);
  const restartServer = () => {
    server = serve();
  };
  const restartHub = () => {
    hub = new Hub({
      registry: scripted.registry,
      agent: scripted.agent,
    });
    server = serve();
  };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(new URL(path, server.url), {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const passkeys: SoftPasskey[] = [];
  // Registers a software passkey through the real HTTP routes and returns the session cookie.
  const signIn = async (): Promise<string> => {
    const setupToken = auth.setupToken ?? "";
    const optionsResponse = await post("/auth/register/options", { setupToken });
    const options = (await optionsResponse.json()) as { challenge: string };
    const passkey = new SoftPasskey(origin);
    passkeys.push(passkey);
    const response = await post("/auth/register", {
      setupToken,
      response: passkey.register(options),
    });
    const cookie = response.headers.get("set-cookie")?.split(";")[0];
    if (response.status !== 204 || !cookie) {
      throw new Error(`sign-in failed: ${response.status}`);
    }
    return cookie;
  };
  const connect = (cookie: string) =>
    new WebSocket(`ws://127.0.0.1:${port}/client`, { headers: { Origin: origin, Cookie: cookie } });
  // Starts a real worker with its own key; approves it unless told not to.
  const startWorker = async (
    repo: string,
    options: { approve?: boolean; name?: string; piVersion?: string } = {},
  ) => {
    const stateDir = mkdtempSync(join(tmpdir(), "pi-lot-worker-state-"));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const identity = loadIdentity(stateDir);
    const name = options.name ?? "dev-1";
    const launch = () => {
      const launched = new Worker(
        {
          hubUrl: `ws://127.0.0.1:${port}/worker`,
          name,
          allowedDirs: [repo],
          piBin: FAKE_PI,
          worktreeDir: join(repo, ".worktrees"),
          stateDir,
          drainTimeoutSeconds: 5,
          logLevel: "info",
          logFormat: "text",
        },
        options.piVersion ?? "1.7.0",
        identity,
      );
      launched.start();
      cleanups.push(() => launched.stop());
      return launched;
    };
    const worker = launch();
    await until(() => workstations.list().some((w) => w.publicKey === identity.publicKey));
    if (options.approve !== false) {
      workstations.decide(identity.publicKey, "approve");
      await until(() => registry.workers.get(name)?.online === true, 10_000);
    }
    return { worker, identity, relaunch: launch };
  };
  return {
    hub,
    server,
    auth,
    origin,
    post,
    signIn,
    passkeys,
    connect,
    workstations,
    terminals,
    port,
    startWorker,
    stopServer,
    restartServer,
    restartHub,
    ...scripted,
  };
}

const ceremony = async (response: Promise<Response>) =>
  (await (await response).json()) as { challenge: string };

function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) {
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        reject(new Error("timed out"));
      } else {
        setTimeout(tick, 10);
      }
    };
    tick();
  });
}

describe("hub server", () => {
  test("serves the chat page with its icon", async () => {
    const { server } = await startHub();
    const page = await (await fetch(server.url)).text();
    const href = page.match(/<link rel="icon"[^>]*href="([^"]+)"/)?.[1];
    expect(href).toBeDefined();
    const icon = await fetch(new URL(href ?? "", server.url));
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toStartWith("image/svg+xml");
  });

  test("only lets a signed-in client from the hub's origin connect", async () => {
    const { server, origin, signIn } = await startHub();
    const upgrade = (headers: Record<string, string>) =>
      fetch(new URL("/client", server.url), { headers: { Upgrade: "websocket", ...headers } });
    expect((await upgrade({ Origin: origin })).status).toBe(401);
    expect((await upgrade({ Origin: origin, Cookie: "pi_lot_session=forged" })).status).toBe(401);
    const cookie = await signIn();
    expect((await upgrade({ Origin: "https://evil.example", Cookie: cookie })).status).toBe(403);
  });

  test("refuses an auth request from another origin", async () => {
    const { post, auth } = await startHub();
    const response = await post(
      "/auth/register/options",
      { setupToken: auth.setupToken },
      { Origin: "https://evil.example" },
    );
    expect(response.status).toBe(403);
  });

  test("reports whether a passkey exists and whether the browser is signed in", async () => {
    const { server, signIn } = await startHub();
    const state = (cookie?: string) =>
      fetch(new URL("/auth/state", server.url), cookie ? { headers: { Cookie: cookie } } : {}).then(
        (response) => response.json(),
      );
    expect(await state()).toEqual({ registered: false, authenticated: false, devNoAuth: false });
    const cookie = await signIn();
    expect(await state(cookie)).toEqual({
      registered: true,
      authenticated: true,
      devNoAuth: false,
    });
    expect(await state()).toEqual({ registered: true, authenticated: false, devNoAuth: false });
  });

  test("a new workstation waits until the user approves it, then connects", async () => {
    const { registry, signIn, connect, startWorker, workstations } = await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    const received: ClientOutput[] = [];
    const client = connect(await signIn());
    cleanups.push(() => client.close());
    client.addEventListener("message", (message) =>
      received.push(JSON.parse(String(message.data))),
    );
    await new Promise((resolve) => client.addEventListener("open", resolve));

    const { identity } = await startWorker(repo, { approve: false });
    await until(() =>
      received.some(
        (o) => o.type === "workstations" && o.workstations.some((w) => w.status === "pending"),
      ),
    );
    expect(registry.workers.get("dev-1")).toBeUndefined();
    expect(workstations.list()).toMatchObject([
      { name: "dev-1", code: identity.code, status: "pending" },
    ]);

    client.send(
      JSON.stringify({
        type: "workstation.decide",
        publicKey: identity.publicKey,
        decision: "approve",
      }),
    );
    await until(() => registry.workers.get("dev-1")?.online === true, 10_000);
    await until(() =>
      received.some(
        (o) =>
          o.type === "workstations" && o.workstations.some((w) => w.online && w.role === "dev"),
      ),
    );
    const lists = received.flatMap((o) => (o.type === "workstations" ? [o.workstations] : []));
    expect(lists.find((list) => list[0]?.status === "pending")?.[0]?.piVersion).toBe("1.7.0");
    expect(lists.at(-1)?.[0]?.piVersion).toBe("1.7.0");

    client.send(
      JSON.stringify({
        type: "workstation.decide",
        publicKey: identity.publicKey,
        decision: "revoke",
      }),
    );
    await until(() => registry.workers.get("dev-1")?.online === false);
    expect(workstations.list()).toMatchObject([{ status: "revoked" }]);
  });

  test("closes a worker whose hello is not signed for this challenge", async () => {
    const { server } = await startHub();
    const stateDir = mkdtempSync(join(tmpdir(), "pi-lot-forged-"));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const identity = loadIdentity(stateDir);
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/worker`);
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event.code)),
    );
    socket.addEventListener("message", () => {
      socket.send(
        JSON.stringify({
          v: 1,
          id: "x",
          seq: 0,
          type: "worker.hello",
          body: {
            name: "intruder",
            publicKey: identity.publicKey,
            signature: identity.signHello("a nonce recorded earlier", "intruder"),
            allowedDirs: [],
            piVersion: "1.7.0",
            sessions: [],
            lastReceived: 0,
          },
        }),
      );
    });
    expect(await closed).toBe(CLOSE_INVALID);
  });

  test("flags a workstation on another Pi version, to the browsers and in the list", async () => {
    const { signIn, connect, startWorker } = await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    const received: ClientOutput[] = [];
    const client = connect(await signIn());
    cleanups.push(() => client.close());
    client.addEventListener("message", (message) =>
      received.push(JSON.parse(String(message.data))),
    );
    await new Promise((resolve) => client.addEventListener("open", resolve));

    await startWorker(repo, { piVersion: "0.0.1" });

    await until(() =>
      received.some(
        (o) =>
          o.type === "workstations" &&
          o.workstations.some((w) => w.piVersion === "0.0.1" && w.piMismatch),
      ),
    );
    await until(() =>
      received.some((o) => o.type === "notice" && o.text.includes("dev-1 runs Pi 0.0.1")),
    );
  });

  test("routes a chat message to a worker session and announces its end", async () => {
    const { registry, script, signIn, connect, startWorker } = await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));

    await startWorker(repo);

    script([
      fauxAssistantMessage(
        fauxToolCall("create_session", { workstation: "dev-1", cwd: repo, prompt: "list files" }),
      ),
      fauxAssistantMessage("Started s-1 on dev-1."),
    ]);

    const received: ClientOutput[] = [];
    const client = connect(await signIn());
    cleanups.push(() => client.close());
    client.addEventListener("message", (message) =>
      received.push(JSON.parse(String(message.data))),
    );
    await new Promise((resolve) => client.addEventListener("open", resolve));
    client.send(JSON.stringify({ type: "message", text: "list the repo files" }));

    await until(() => received.some((output) => output.type === "notice"));
    expect(
      received.filter((output) => output.type !== "workstations" && output.type !== "sessions"),
    ).toEqual([
      { type: "reply", text: "Started s-1 on dev-1." },
      { type: "notice", text: "Session s-1 on dev-1 finished." },
    ]);
    expect(registry.sessions.get("s-1")?.status).toBe("idle");
  });

  test("a browser following a session gets its tool calls and text", async () => {
    const { script, signIn, connect, startWorker, registry } = await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    };
    Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: repo, env });
    Bun.spawnSync(["git", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo, env });
    await startWorker(repo);

    const received: ClientOutput[] = [];
    const client = connect(await signIn());
    cleanups.push(() => client.close());
    client.addEventListener("message", (message) =>
      received.push(JSON.parse(String(message.data))),
    );
    await new Promise((resolve) => client.addEventListener("open", resolve));
    script([
      fauxAssistantMessage(
        fauxToolCall("create_session", {
          workstation: "dev-1",
          cwd: repo,
          prompt: "write: notes.txt",
        }),
      ),
      fauxAssistantMessage("Started s-1."),
    ]);
    client.send(JSON.stringify({ type: "message", text: "take notes" }));
    await until(() => registry.sessions.has("s-1"));
    client.send(JSON.stringify({ type: "session.follow", sessionId: "s-1" }));

    let held: ClientActivity | null = null;
    await until(() => {
      held = received.reduce<ClientActivity | null>(
        (activity, output) =>
          output.type === "activity" ? applyActivity(activity, output) : activity,
        null,
      );
      return held?.turn?.endedAt != null;
    }, 10_000);
    expect(held).toMatchObject({
      sessionId: "s-1",
      events: [
        { kind: "tool", tool: "write", input: "notes.txt", status: "ok" },
        { kind: "text", text: "wrote notes.txt" },
      ],
      context: { window: 200_000, percent: 20.5 },
    });
  });

  test("a full queue to an offline workstation refuses new commands", async () => {
    const { registry, startWorker } = await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    const { worker } = await startWorker(repo);
    await worker.stop();
    await until(() => registry.workers.get("dev-1")?.online === false);

    const send = registry.workers.get("dev-1")?.send;
    const abort = { type: "session.abort", body: { sessionId: "s-none" } } as const;
    for (let queued = 0; queued < DEFAULT_QUEUE_LIMIT; queued++) {
      expect(send?.(abort)).toBe(true);
    }
    expect(send?.(abort)).toBe(false);
    expect(registry.createSession({ worker: "dev-1", cwd: repo, prompt: "go" })).toEqual({
      ok: false,
      error: expect.stringContaining("is offline"),
    });
  });

  test("an event a workstation sends while the hub is down arrives once the hub is back", async () => {
    const { hub, registry, startWorker, stopServer, restartServer } = await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    const { worker } = await startWorker(repo);
    const seen: WorkerEvent[] = [];
    const original = hub.workerEvent.bind(hub);
    hub.workerEvent = (name, event) => {
      seen.push(event);
      original(name, event);
    };

    stopServer();
    await until(() => registry.workers.get("dev-1")?.online === false);
    expect(
      worker.connection.send({
        type: "session.error",
        body: { sessionId: "s-x", message: "sent while the hub was down" },
      }),
    ).toBe(true);
    restartServer();
    await until(() => seen.length > 0, 15_000);
    await Bun.sleep(200);
    expect(seen).toEqual([
      { type: "session.error", body: { sessionId: "s-x", message: "sent while the hub was down" } },
    ]);
  }, 20_000);

  test("a command queued for an offline workstation reaches it when it reconnects", async () => {
    const { hub, registry, startWorker } = await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    const { worker, relaunch } = await startWorker(repo);
    const seen: WorkerEvent[] = [];
    const original = hub.workerEvent.bind(hub);
    hub.workerEvent = (name, event) => {
      seen.push(event);
      original(name, event);
    };

    await worker.stop();
    await until(() => registry.workers.get("dev-1")?.online === false);
    const sendToDev1 = registry.workers.get("dev-1")?.send;
    expect(
      sendToDev1?.({
        type: "session.create",
        body: { sessionId: "s-q", cwd: repo, prompt: "queued while offline", readOnly: true },
      }),
    ).toBe(true);
    relaunch();
    await until(() => seen.some((e) => e.type === "session.finished"), 15_000);
    const lifecycle = seen.map((e) => e.type).filter((type) => type !== "session.activity");
    expect(lifecycle).toEqual(["session.started", "session.finished"]);
  }, 20_000);
});

type Hub_ = Awaited<ReturnType<typeof startHub>>;

// Confirms with the owner's passkey, then creates a terminal token through the HTTP route.
async function createTerminal(hub: Hub_, cookie: string, name = "laptop") {
  const asOwner = { Cookie: cookie };
  const options = await ceremony(hub.post("/auth/confirm/options", {}, asOwner));
  const passkey = hub.passkeys[0] as SoftPasskey;
  await hub.post("/auth/confirm", { response: passkey.authenticate(options) }, asOwner);
  const response = await hub.post("/auth/terminals", { name }, asOwner);
  return {
    response,
    body: (await response.json()) as { id: string; name: string; token: string },
  };
}

function openTerminal(port: number, token: string | null) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/terminal`, {
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
  });
  const received: TerminalOutput[] = [];
  socket.addEventListener("message", (message) => received.push(JSON.parse(String(message.data))));
  const opened = new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("close", (event) => reject(new Error(`closed ${event.code}`)));
  });
  opened.catch(() => {});
  const closed = new Promise<number>((resolve) =>
    socket.addEventListener("close", (event) => resolve(event.code)),
  );
  return { socket, received, opened, closed };
}

// Every input a browser may send, so a new type of input has to be listed here.
const EVERY_INPUT: { [K in ClientInput["type"]]: Extract<ClientInput, { type: K }> } = {
  message: { type: "message", text: "start a session" },
  "workstation.decide": { type: "workstation.decide", publicKey: "k", decision: "approve" },
  "session.send": { type: "session.send", sessionId: "s-1", text: "hi", delivery: "steer" },
  "session.abort": { type: "session.abort", sessionId: "s-1" },
  "session.follow": { type: "session.follow", sessionId: "s-1" },
};

describe("terminal", () => {
  test("a token takes a fresh passkey confirmation, is shown once, and is listed without it", async () => {
    const hub = await startHub();
    const cookie = await hub.signIn();
    const list = (headers: Record<string, string>) =>
      fetch(new URL("/auth/terminals", hub.server.url), { headers });
    expect((await list({})).status).toBe(401);
    expect((await hub.post("/auth/terminals", { name: "laptop" }, { Cookie: cookie })).status).toBe(
      403,
    );
    expect(
      (
        await hub.post(
          "/auth/terminals",
          { name: "laptop" },
          { Cookie: cookie, Origin: "https://evil.example" },
        )
      ).status,
    ).toBe(403);

    const { response, body } = await createTerminal(hub, cookie);
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body.token).toStartWith("pilot_t_");
    const listed = await (await list({ Cookie: cookie })).json();
    expect(listed).toEqual([
      {
        id: body.id,
        name: "laptop",
        createdAt: expect.any(Number),
        lastUsedAt: null,
        connected: false,
      },
    ]);
    expect(JSON.stringify(listed)).not.toContain(body.token);
    expect((await hub.post("/auth/terminals", { name: " " }, { Cookie: cookie })).status).toBe(400);
    // The confirmation went into the first token: a second one needs a passkey again.
    expect((await hub.post("/auth/terminals", { name: "desk" }, { Cookie: cookie })).status).toBe(
      403,
    );
  });

  test("a request that carries an Origin, as a browser's does, is refused even with a token", async () => {
    const hub = await startHub();
    const { body } = await createTerminal(hub, await hub.signIn());
    const socket = new WebSocket(`ws://127.0.0.1:${hub.port}/terminal`, {
      headers: { Authorization: `Bearer ${body.token}`, Origin: hub.origin },
    });
    expect(
      await new Promise<boolean>((resolve) => {
        socket.addEventListener("open", () => resolve(true));
        socket.addEventListener("close", () => resolve(false));
      }),
    ).toBe(false);
  });

  test("a terminal connects with its token in a header only, and never signs in a browser", async () => {
    const hub = await startHub();
    const cookie = await hub.signIn();
    const { body } = await createTerminal(hub, cookie);
    const refused = openTerminal(hub.port, "pilot_t_wrong");
    expect(await refused.closed).not.toBe(1000);
    const tokenless = openTerminal(hub.port, null);
    expect(await tokenless.closed).not.toBe(1000);
    const inUrl = new WebSocket(`ws://127.0.0.1:${hub.port}/terminal?token=${body.token}`);
    expect(
      await new Promise<boolean>((resolve) => {
        inUrl.addEventListener("open", () => resolve(true));
        inUrl.addEventListener("close", () => resolve(false));
      }),
    ).toBe(false);
    const asTerminal = { Authorization: `Bearer ${body.token}` };
    expect(
      (await fetch(new URL("/auth/terminals", hub.server.url), { headers: asTerminal })).status,
    ).toBe(401);
    const state = (await (
      await fetch(new URL("/auth/state", hub.server.url), { headers: asTerminal })
    ).json()) as { authenticated: boolean };
    expect(state.authenticated).toBe(false);

    const terminal = openTerminal(hub.port, body.token);
    cleanups.push(() => terminal.socket.close());
    await terminal.opened;
    await until(() => terminal.received.some((output) => output.type === "sessions"));
    const listed = (await (
      await fetch(new URL("/auth/terminals", hub.server.url), { headers: { Cookie: cookie } })
    ).json()) as Array<{ connected: boolean; lastUsedAt: number | null }>;
    expect(listed[0]).toMatchObject({ connected: true, lastUsedAt: expect.any(Number) });
  });

  test("the hub refuses every input of a terminal but a message, following and messaging a session", async () => {
    const hub = await startHub();
    const cookie = await hub.signIn();
    const { body } = await createTerminal(hub, cookie);
    const calls: string[] = [];
    hub.hub.receive = () => calls.push("receive");
    hub.hub.follow = () => calls.push("follow");
    hub.hub.sendToSession = () => calls.push("sendToSession");
    hub.registry.abortSession = () => {
      calls.push("abortSession");
      return { ok: false, error: "spied" };
    };
    hub.workstations.decide = () => {
      calls.push("decide");
      return { ok: true };
    };
    const terminal = openTerminal(hub.port, body.token);
    cleanups.push(() => terminal.socket.close());
    await terminal.opened;

    for (const input of Object.values(EVERY_INPUT)) {
      ClientInput.parse(input);
      const errors = terminal.received.filter((output) => output.type === "error").length;
      const before = calls.length;
      terminal.socket.send(JSON.stringify(input));
      if (
        input.type === "message" ||
        input.type === "session.follow" ||
        input.type === "session.send"
      ) {
        await until(() => calls.length > before);
        continue;
      }
      await until(
        () => terminal.received.filter((output) => output.type === "error").length > errors,
      );
      expect(terminal.received.at(-1)).toEqual({
        type: "error",
        text: `A terminal cannot send ${input.type}: use the web interface.`,
      });
    }
    expect(calls).toEqual(["receive", "sendToSession", "follow"]);
  });

  test("a terminal chats with the hub: its message reaches the LLM and the reply comes back", async () => {
    const hub = await startHub();
    const cookie = await hub.signIn();
    const { body } = await createTerminal(hub, cookie);
    hub.script([fauxAssistantMessage("All quiet.")]);
    const terminal = openTerminal(hub.port, body.token);
    cleanups.push(() => terminal.socket.close());
    await terminal.opened;
    terminal.socket.send(JSON.stringify({ type: "message", text: "anything running?" }));
    await until(() => terminal.received.some((output) => output.type === "reply"));
    expect(terminal.received.find((output) => output.type === "reply")).toEqual({
      type: "reply",
      text: "All quiet.",
    });
    expect(hub.prompts.at(-1)).toEndWith("anything running?");
  });

  test("a terminal follows a session, and its message marks the turn it starts", async () => {
    const hub = await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-terminal-repo-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    };
    Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: repo, env });
    Bun.spawnSync(["git", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo, env });
    await hub.startWorker(repo);
    const cookie = await hub.signIn();
    const browser: ClientOutput[] = [];
    const client = hub.connect(cookie);
    cleanups.push(() => client.close());
    client.addEventListener("message", (message) => browser.push(JSON.parse(String(message.data))));
    await new Promise((resolve) => client.addEventListener("open", resolve));
    hub.script([
      fauxAssistantMessage(
        fauxToolCall("create_session", { workstation: "dev-1", cwd: repo, prompt: "write: a.txt" }),
      ),
      fauxAssistantMessage("Started s-1."),
    ]);
    client.send(JSON.stringify({ type: "message", text: "take notes" }));
    await until(() => hub.registry.sessions.get("s-1")?.status === "idle", 10_000);

    const { body } = await createTerminal(hub, cookie);
    const terminal = openTerminal(hub.port, body.token);
    cleanups.push(() => terminal.socket.close());
    await terminal.opened;
    terminal.socket.send(JSON.stringify({ type: "session.follow", sessionId: "s-1" }));
    const held = () =>
      terminal.received.reduce<ClientActivity | null>(
        (activity, output) =>
          output.type === "activity" ? applyActivity(activity, output) : activity,
        null,
      );
    await until(() => held()?.turn?.endedAt != null, 10_000);
    expect(held()?.turn?.from).toBeNull();
    const firstTurn = held()?.turn?.startedAt;

    terminal.socket.send(
      JSON.stringify({
        type: "session.send",
        sessionId: "s-1",
        text: "write: b.txt",
        delivery: "steer",
      }),
    );
    await until(
      () => held()?.turn?.startedAt !== firstTurn && held()?.turn?.endedAt != null,
      10_000,
    );
    expect(held()?.turn?.from).toBe("terminal");
    expect(held()?.events).toContainEqual(
      expect.objectContaining({ kind: "tool", tool: "write", input: "b.txt" }),
    );
    await until(() =>
      browser.some(
        (output) =>
          output.type === "sessions" &&
          output.sessions.some((session) => session.turn?.from === "terminal"),
      ),
    );
  }, 20_000);

  test("revoking a token closes its terminal at once and refuses it from then on", async () => {
    const hub = await startHub();
    const cookie = await hub.signIn();
    const { body } = await createTerminal(hub, cookie);
    const terminal = openTerminal(hub.port, body.token);
    await terminal.opened;
    const revoke = (headers: Record<string, string>) =>
      fetch(new URL(`/auth/terminals/${body.id}`, hub.server.url), {
        method: "DELETE",
        headers: { Origin: hub.origin, ...headers },
      });
    expect((await revoke({})).status).toBe(401);
    expect((await revoke({ Cookie: cookie, Origin: "https://evil.example" })).status).toBe(403);
    expect((await revoke({ Cookie: cookie })).status).toBe(204);
    expect(await terminal.closed).toBe(CLOSE_REVOKED);
    expect((await revoke({ Cookie: cookie })).status).toBe(404);
    const again = openTerminal(hub.port, body.token);
    expect(await again.closed).not.toBe(1000);
    expect(hub.terminals.list()).toEqual([]);
  });
});

describe("without authentication, for development", () => {
  const upgrade = (hub: Hub_, path: string, headers: Record<string, string>) =>
    fetch(new URL(path, hub.server.url), { headers: { Upgrade: "websocket", ...headers } });

  test("the web interface works with no passkey and keeps no sign-in to offer", async () => {
    const hub = await startHub({ devNoAuth: true });
    const state = await (await fetch(new URL("/auth/state", hub.server.url))).json();
    expect(state).toEqual({ registered: false, authenticated: true, devNoAuth: true });
    const client = new WebSocket(`ws://127.0.0.1:${hub.port}/client`, {
      headers: { Origin: hub.origin },
    });
    cleanups.push(() => client.close());
    const received: ClientOutput[] = [];
    client.addEventListener("message", (message) =>
      received.push(JSON.parse(String(message.data))),
    );
    await until(() => received.some((output) => output.type === "workstations"));
    for (const path of [
      "/auth/register/options",
      "/auth/login/options",
      "/auth/confirm/options",
      "/auth/login",
      "/auth/confirm",
    ]) {
      expect((await hub.post(path, {})).status).toBe(403);
    }
    expect(
      (await hub.post("/auth/register", { setupToken: hub.auth.setupToken, response: {} })).status,
    ).toBe(403);
    expect((await hub.post("/auth/terminals", { name: "laptop" })).status).toBe(403);
    expect(hub.terminals.list()).toEqual([]);
    expect((await fetch(new URL("/auth/terminals", hub.server.url))).status).toBe(200);
  });

  test("refuses another origin, no origin and another host, against pages and DNS rebinding", async () => {
    const hub = await startHub({ devNoAuth: true });
    expect((await upgrade(hub, "/client", {})).status).toBe(403);
    expect((await upgrade(hub, "/client", { Origin: "https://evil.example" })).status).toBe(403);
    expect((await upgrade(hub, "/client", { Origin: `http://localhost:${hub.port}` })).status).toBe(
      403,
    );
    const rebound = { Origin: `http://evil.example:${hub.port}`, Host: `evil.example:${hub.port}` };
    expect((await upgrade(hub, "/client", rebound)).status).toBe(403);
    expect(
      (await upgrade(hub, "/client", { Origin: hub.origin, Host: `evil.example:${hub.port}` }))
        .status,
    ).toBe(403);
    expect((await hub.post("/auth/logout", {}, { Origin: "https://evil.example" })).status).toBe(
      403,
    );
    expect((await hub.post("/auth/logout", {}, { Host: `evil.example:${hub.port}` })).status).toBe(
      403,
    );
    expect(
      (
        await fetch(new URL("/auth/state", hub.server.url), {
          headers: { Host: `evil.example:${hub.port}` },
        })
      ).status,
    ).toBe(403);
  });

  test("serves only the public URL's exact host, port included", async () => {
    const hub = await startHub({ devNoAuth: true });
    const state = (host: string) =>
      fetch(new URL("/auth/state", hub.server.url), { headers: { Host: host } });
    expect((await state(`127.0.0.1:${hub.port}`)).status).toBe(200);
    for (const host of ["127.0.0.1", `localhost:${hub.port}`, `127.0.0.1:${hub.port + 1}`]) {
      expect((await state(host)).status).toBe(403);
      expect((await upgrade(hub, "/client", { Origin: hub.origin, Host: host })).status).toBe(403);
      expect((await upgrade(hub, "/terminal", { Host: host })).status).toBe(403);
    }
  });

  test("revoking a terminal token checks the origin and the host too", async () => {
    const hub = await startHub({ devNoAuth: true });
    const revoke = (headers: Record<string, string>) =>
      fetch(new URL("/auth/terminals/unknown", hub.server.url), { method: "DELETE", headers });
    expect((await revoke({})).status).toBe(403);
    expect((await revoke({ Origin: "https://evil.example" })).status).toBe(403);
    expect((await revoke({ Origin: hub.origin, Host: `evil.example:${hub.port}` })).status).toBe(
      403,
    );
    expect((await revoke({ Origin: hub.origin })).status).toBe(404);
  });

  test("a terminal chats with no token, and a request with an Origin is still refused", async () => {
    const hub = await startHub({ devNoAuth: true });
    expect((await upgrade(hub, "/terminal", { Origin: hub.origin })).status).toBe(403);
    expect((await upgrade(hub, "/terminal", { Host: `evil.example:${hub.port}` })).status).toBe(
      403,
    );
    hub.script([fauxAssistantMessage("All quiet.")]);
    const terminal = openTerminal(hub.port, null);
    cleanups.push(() => terminal.socket.close());
    await terminal.opened;
    terminal.socket.send(JSON.stringify({ type: "message", text: "anything running?" }));
    await until(() => terminal.received.some((output) => output.type === "reply"));
    expect(hub.prompts.at(-1)).toEndWith("anything running?");
    terminal.socket.send(JSON.stringify(EVERY_INPUT["workstation.decide"]));
    await until(() => terminal.received.some((output) => output.type === "error"));
  });

  test("a workstation still waits for its approval in the web interface", async () => {
    const hub = await startHub({ devNoAuth: true });
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-dev-no-auth-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    const client = new WebSocket(`ws://127.0.0.1:${hub.port}/client`, {
      headers: { Origin: hub.origin },
    });
    cleanups.push(() => client.close());
    await new Promise((resolve) => client.addEventListener("open", resolve));
    const { identity } = await hub.startWorker(repo, { approve: false });
    expect(hub.registry.workers.get("dev-1")).toBeUndefined();
    expect(hub.workstations.list()).toMatchObject([{ name: "dev-1", status: "pending" }]);
    client.send(
      JSON.stringify({
        type: "workstation.decide",
        publicKey: identity.publicKey,
        decision: "approve",
      }),
    );
    await until(() => hub.registry.workers.get("dev-1")?.online === true, 10_000);
  });
});
