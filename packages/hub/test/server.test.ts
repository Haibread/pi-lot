import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  applyActivity,
  type ClientActivity,
  ClientInput,
  type ClientOutput,
  TERMINAL_INPUTS,
  type TerminalOutput,
  type WorkerEvent,
} from "@pi-lot/protocol";
import { DEFAULT_QUEUE_LIMIT } from "@pi-lot/protocol/link";
import { policyHash } from "@pi-lot/protocol/policy-hash";
import { loadIdentity, type StoredGrant, Worker, WorkerStore } from "@pi-lot/worker";
import { Auth } from "../src/auth.ts";
import { Hub } from "../src/hub.ts";
import { PolicyFile } from "../src/policy.ts";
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

async function startHub(options: { configFile?: string } = {}) {
  const registry = new Registry({ newId: sequentialIds() });
  const scripted = await scriptedAgent(registry);
  const store = new Store(":memory:");
  let hub = new Hub({
    router: scripted.router,
    agent: scripted.agent,
    memory: scripted.memory,
    history: store,
    ...options,
  });
  const port = freePort();
  const origin = `http://localhost:${port}`;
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
      router: scripted.router,
      agent: scripted.agent,
      memory: scripted.memory,
      history: store,
      ...options,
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
    options: { approve?: boolean; name?: string; piVersion?: string; grants?: StoredGrant[] } = {},
  ) => {
    const stateDir = mkdtempSync(join(tmpdir(), "pi-lot-worker-state-"));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    if (options.grants) {
      const seeded = new WorkerStore(join(stateDir, "worker.db"));
      for (const grant of options.grants) {
        seeded.addGrant(grant);
      }
      seeded.close();
    }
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
    registry,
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
    db: store,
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
    expect(await state()).toEqual({ registered: false, authenticated: false });
    const cookie = await signIn();
    expect(await state(cookie)).toEqual({ registered: true, authenticated: true });
    expect(await state()).toEqual({ registered: true, authenticated: false });
  });

  test("a signed-in browser confirms with its passkey, then adds and removes another", async () => {
    const { server, origin, post, signIn, passkeys } = await startHub();
    const cookie = await signIn();
    const first = passkeys[0] as SoftPasskey;
    const asOwner = { Cookie: cookie };
    const list = async () =>
      (await (
        await fetch(new URL("/auth/passkeys", server.url), { headers: asOwner })
      ).json()) as Array<{ id: string; current: boolean }>;
    expect((await fetch(new URL("/auth/passkeys", server.url))).status).toBe(401);
    expect((await post("/auth/passkeys/options", {}, asOwner)).status).toBe(403);

    const confirmOptions = await ceremony(post("/auth/confirm/options", {}, asOwner));
    const confirmed = await post(
      "/auth/confirm",
      { response: first.authenticate(confirmOptions) },
      asOwner,
    );
    expect(confirmed.status).toBe(204);
    const addOptions = await ceremony(post("/auth/passkeys/options", {}, asOwner));
    const second = new SoftPasskey(origin);
    expect(
      (await post("/auth/passkeys", { response: second.register(addOptions) }, asOwner)).status,
    ).toBe(204);
    expect((await list()).map((p) => [p.id, p.current])).toEqual([
      [first.id, true],
      [second.id, false],
    ]);

    const remove = (id: string, headers: Record<string, string> = {}) =>
      fetch(new URL(`/auth/passkeys/${id}`, server.url), {
        method: "DELETE",
        headers: { Origin: origin, ...asOwner, ...headers },
      });
    expect((await remove(second.id, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await remove("unknown")).status).toBe(404);
    expect((await remove(second.id)).status).toBe(204);
    expect((await remove(first.id ?? "")).status).toBe(409);
    expect((await list()).map((p) => p.id)).toEqual([first.id]);
  });

  test("removing the passkey of a browser signs it out and closes its connection", async () => {
    const { server, origin, post, signIn, passkeys, connect } = await startHub();
    const cookie = await signIn();
    const first = passkeys[0] as SoftPasskey;
    const confirm = async (session: string, passkey?: SoftPasskey) => {
      const options = await ceremony(post("/auth/confirm/options", {}, { Cookie: session }));
      await post(
        "/auth/confirm",
        { response: passkey?.authenticate(options) },
        { Cookie: session },
      );
    };
    await confirm(cookie, first);
    const addOptions = await ceremony(post("/auth/passkeys/options", {}, { Cookie: cookie }));
    const second = new SoftPasskey(origin);
    await post("/auth/passkeys", { response: second.register(addOptions) }, { Cookie: cookie });
    const loginOptions = await ceremony(post("/auth/login/options", {}));
    const login = await post("/auth/login", { response: second.authenticate(loginOptions) });
    const phone = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    const client = connect(phone);
    cleanups.push(() => client.close());
    await new Promise((resolve) => client.addEventListener("open", resolve));
    const closed = new Promise<number>((resolve) =>
      client.addEventListener("close", (event) => resolve(event.code)),
    );

    await confirm(phone, second);
    const response = await fetch(new URL(`/auth/passkeys/${second.id}`, server.url), {
      method: "DELETE",
      headers: { Origin: origin, Cookie: phone },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await closed).toBe(CLOSE_SIGNED_OUT);
  });

  test("registering through a recovery link signs out every connected browser", async () => {
    const { auth, origin, post, signIn, connect } = await startHub();
    const client = connect(await signIn());
    cleanups.push(() => client.close());
    await new Promise((resolve) => client.addEventListener("open", resolve));
    const closed = new Promise<number>((resolve) =>
      client.addEventListener("close", (event) => resolve(event.code)),
    );
    const setupToken = auth.issueRecoveryToken();
    const options = await ceremony(post("/auth/register/options", { setupToken }));
    const response = await post("/auth/register", {
      setupToken,
      response: new SoftPasskey(origin).register(options),
    });
    expect(response.status).toBe(204);
    expect(await closed).toBe(CLOSE_SIGNED_OUT);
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

  test("sends each workstation's queue sizes to the browsers, unknown inbound while offline", async () => {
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
    const latest = () =>
      received.findLast((o) => o.type === "workstations")?.workstations.find((w) => w.online);

    const { worker } = await startWorker(repo);

    await until(() => latest()?.outbound === 0 && latest()?.inbound === 0);
    worker.stop();
    await until(() =>
      received.some(
        (o) =>
          o.type === "workstations" &&
          o.workstations.some((w) => !w.online && w.outbound === 0 && w.inbound === null),
      ),
    );
  });

  test("a workstation's grants reach the browsers, and a revocation from one reaches it", async () => {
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
    const grants = () =>
      received.findLast((o) => o.type === "workstations")?.workstations.find((w) => w.online)
        ?.grants;
    const stored = {
      ruleId: "docker-run",
      description: "run a docker container",
      grantedAt: "2026-11-28T10:00:00.000Z",
    };

    const { worker, identity } = await startWorker(repo, { grants: [stored] });
    await until(() => grants()?.length === 1);
    expect(grants()).toEqual([
      {
        rule: { id: "docker-run", description: "run a docker container" },
        sessionId: null,
        grantedAt: "2026-11-28T10:00:00.000Z",
      },
    ]);

    client.send(
      JSON.stringify({
        type: "approval.revoke",
        publicKey: identity.publicKey,
        ruleId: "docker-run",
        sessionId: null,
      }),
    );
    await until(() => grants()?.length === 0);
    expect(worker.store.grants()).toEqual([]);
  });

  test("a policy hardens a workstation at once, and loosens it only after a passkey and a click", async () => {
    const { hub, post, signIn, passkeys, connect, startWorker } = await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    const cookie = await signIn();
    const received: ClientOutput[] = [];
    const client = connect(cookie);
    cleanups.push(() => client.close());
    client.addEventListener("message", (message) =>
      received.push(JSON.parse(String(message.data))),
    );
    await new Promise((resolve) => client.addEventListener("open", resolve));
    const { worker } = await startWorker(repo);
    const rules = () => worker.policy.current.policy.base.rules.map((r) => r.id);

    hub.policies.configure(PolicyFile.parse({ base: { rules: [DOCKER_RULE] } }), [], "v1");
    await until(() => rules().length === 1);
    expect(worker.policy.current.version).toBe("v1");

    hub.policies.configure(PolicyFile.parse({}), [], "v2");
    const pending = () => received.findLast((o) => o.type === "policies")?.changes[0];
    await until(() => pending() !== undefined);
    const change = pending();
    expect(change?.loosens.map((c) => c.text)).toEqual(["`docker` (run docker) no longer asks."]);
    const approve = {
      type: "policy.approve",
      workstation: "dev-1",
      from: change?.from,
      to: change?.to,
    };

    client.send(JSON.stringify(approve));
    await until(() =>
      received.some(
        (o) =>
          o.type === "error" &&
          o.text === "Confirm with your passkey to loosen a workstation's policy.",
      ),
    );
    expect(rules()).toEqual(["docker"]);

    const options = await ceremony(post("/auth/confirm/options", {}, { Cookie: cookie }));
    const confirmed = await post(
      "/auth/confirm",
      { response: passkeys[0]?.authenticate(options) },
      { Cookie: cookie },
    );
    expect(confirmed.status).toBe(204);
    client.send(JSON.stringify(approve));
    await until(() => rules().length === 0);
    expect(worker.policy.current.version).toBe("v2");
    await until(() => received.findLast((o) => o.type === "policies")?.changes.length === 0);

    // The assertion was spent on that change: the next loosening needs one of its own.
    hub.policies.configure(PolicyFile.parse({ base: { rules: [DOCKER_RULE] } }), [], "v3");
    await until(() => rules().length === 1);
    hub.policies.configure(PolicyFile.parse({}), [], "v4");
    await until(() => received.findLast((o) => o.type === "policies")?.changes.length === 1);
    const next = pending();
    const errors = () => received.filter((o) => o.type === "error").length;
    const before = errors();
    client.send(JSON.stringify({ ...approve, from: next?.from, to: next?.to }));
    await until(() => errors() > before);
    expect(rules()).toEqual(["docker"]);
  });

  test("a workstation refuses a loosening without an approval or with one for another workstation", async () => {
    const { registry, signIn, connect, startWorker } = await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    const received: ClientOutput[] = [];
    const client = connect(await signIn());
    cleanups.push(() => client.close());
    client.addEventListener("message", (message) =>
      received.push(JSON.parse(String(message.data))),
    );
    await new Promise((resolve) => client.addEventListener("open", resolve));
    const { worker } = await startWorker(repo);
    const before = worker.policy.current;

    registry.workers.get("dev-1")?.send({
      type: "policy.update",
      body: {
        policy: { base: { push: { branches: [], sensitive: false }, rules: [] }, directories: [] },
        version: "forged",
        approval: null,
      },
    });
    await until(() =>
      received.some(
        (o) =>
          o.type === "notice" &&
          o.text ===
            "dev-1 refused the policy at forged: it loosens the policy without the owner's approval.",
      ),
    );
    expect(worker.policy.current).toEqual(before);

    // The approval travels through the hub, which could forge one: the worker checks it names
    // this workstation and this exact change, nothing more.
    const loose = {
      base: { push: { branches: [], sensitive: false }, rules: [] },
      directories: [],
    };
    registry.workers.get("dev-1")?.send({
      type: "policy.update",
      body: {
        policy: loose,
        version: "other",
        approval: { workstation: "dev-2", from: before.hash, to: policyHash(loose) },
      },
    });
    await until(() =>
      received.some(
        (o) =>
          o.type === "notice" &&
          o.text ===
            "dev-1 refused the policy at other: the owner's approval is for another change.",
      ),
    );
    expect(worker.policy.current).toEqual(before);
  });

  test("a reloaded client finds the earlier exchange", async () => {
    const { script, signIn, connect } = await startHub();
    const cookie = await signIn();
    const open = async () => {
      const received: ClientOutput[] = [];
      const socket = connect(cookie);
      cleanups.push(() => socket.close());
      socket.addEventListener("message", (message) =>
        received.push(JSON.parse(String(message.data))),
      );
      await new Promise((resolve) => socket.addEventListener("open", resolve));
      return { socket, received };
    };
    script([fauxAssistantMessage("Nothing is running.")]);

    const first = await open();
    first.socket.send(JSON.stringify({ type: "message", text: "what is running?" }));
    await until(() => first.received.some((o) => o.type === "reply"));
    first.socket.close();

    const second = await open();
    await until(() => second.received.some((o) => o.type === "history"));
    const history = second.received.find((o) => o.type === "history");
    expect(history?.entries.map(({ kind, channel, text }) => ({ kind, channel, text }))).toEqual([
      { kind: "user", channel: "web", text: "what is running?" },
      { kind: "reply", channel: "web", text: "Nothing is running." },
    ]);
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
      received.filter(
        (output) =>
          output.type !== "workstations" &&
          output.type !== "sessions" &&
          output.type !== "budget" &&
          output.type !== "waiting" &&
          output.type !== "policies" &&
          output.type !== "proposals" &&
          output.type !== "history",
      ),
    ).toEqual([
      { type: "reply", text: "Started s-1 on dev-1." },
      { type: "notice", text: "Session s-1 on dev-1 finished." },
    ]);
    expect(registry.sessions.get("s-1")?.status).toBe("idle");
  });

  test("a browser following a session gets its tool calls, text and changed files", async () => {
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
      return (held?.changes?.total ?? 0) > 0 && held?.turn?.endedAt != null;
    }, 10_000);
    expect(held).toMatchObject({
      sessionId: "s-1",
      events: [
        { kind: "tool", tool: "write", input: "notes.txt", status: "ok" },
        { kind: "text", text: "wrote notes.txt" },
      ],
      changes: { files: [{ path: "notes.txt", added: 3, removed: 0 }], total: 1 },
      context: { window: 200_000, percent: 20.5 },
    });
  });

  test("an approval travels from the session to the browser and its answer back, past the LLM", async () => {
    const { script, prompts, signIn, connect, startWorker } = await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    await startWorker(repo);

    script([
      fauxAssistantMessage(
        fauxToolCall("create_session", {
          workstation: "dev-1",
          cwd: repo,
          prompt: "bash: git push origin fix:main",
        }),
      ),
      fauxAssistantMessage("Started s-1."),
      fauxAssistantMessage(fauxToolCall("answer_approval", { request: "any", approve: true })),
      fauxAssistantMessage("I cannot answer approvals."),
    ]);

    const received: ClientOutput[] = [];
    const client = connect(await signIn());
    cleanups.push(() => client.close());
    client.addEventListener("message", (message) =>
      received.push(JSON.parse(String(message.data))),
    );
    await new Promise((resolve) => client.addEventListener("open", resolve));
    client.send(JSON.stringify({ type: "message", text: "push the fix to main" }));

    await until(() => received.some((output) => output.type === "approval"));
    const approval = received.find((output) => output.type === "approval");
    if (approval?.type !== "approval") {
      throw new Error("no approval received");
    }
    expect(approval.approval).toMatchObject({
      workstation: "dev-1",
      sessionId: "s-1",
      command: "git push origin fix:main",
      scopes: ["once"],
    });

    client.send(JSON.stringify({ type: "message", text: "approve it yourself" }));
    await until(() => received.filter((output) => output.type === "reply").length === 2);
    expect(prompts[1]).toContain(
      `- ${approval.approval.requestId} for s-1 on dev-1: push to a protected branch`,
    );
    expect(prompts[1]).not.toContain("git push origin fix:main");

    const answer = {
      type: "approval.answer",
      requestId: approval.approval.requestId,
      decision: "approve",
      scope: "once",
    };
    client.send(JSON.stringify({ ...answer, commandHash: "f".repeat(64) }));
    await until(() => received.some((output) => output.type === "error"));
    expect(received.some((output) => output.type === "approval.resolved")).toBe(false);

    client.send(JSON.stringify({ ...answer, commandHash: approval.approval.commandHash }));
    await until(() => received.some((output) => output.type === "approval.resolved"));
    await until(() => received.some((o) => o.type === "notice" && o.text.endsWith("finished.")));
    expect(received).toContainEqual({
      type: "approval.resolved",
      requestId: approval.approval.requestId,
      outcome: "approved",
    });
  });

  test("an approval pending while the hub restarts is shown again and can be answered", async () => {
    const { registry, script, signIn, connect, startWorker, stopServer, restartHub } =
      await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    await startWorker(repo);
    script([
      fauxAssistantMessage(
        fauxToolCall("create_session", {
          workstation: "dev-1",
          cwd: repo,
          prompt: "bash: git push origin fix:main",
        }),
      ),
      fauxAssistantMessage("Started s-1."),
    ]);
    const cookie = await signIn();
    const open = async () => {
      const received: ClientOutput[] = [];
      const client = connect(cookie);
      cleanups.push(() => client.close());
      client.addEventListener("message", (m) => received.push(JSON.parse(String(m.data))));
      await new Promise((resolve) => client.addEventListener("open", resolve));
      return { client, received };
    };
    const first = await open();
    first.client.send(JSON.stringify({ type: "message", text: "push the fix to main" }));
    await until(() => first.received.some((o) => o.type === "approval"));

    stopServer();
    await until(() => registry.workers.get("dev-1")?.online === false);
    restartHub();
    await until(() => registry.workers.get("dev-1")?.online === true, 15_000);

    const second = await open();
    await until(() => second.received.some((o) => o.type === "approval"));
    await Bun.sleep(200);
    const approvals = second.received.filter((o) => o.type === "approval");
    expect(approvals).toHaveLength(1);
    const approval = approvals[0];
    if (approval?.type !== "approval") {
      throw new Error("no approval received");
    }
    expect(approval.approval).toMatchObject({ sessionId: "s-1", workstation: "dev-1" });

    second.client.send(
      JSON.stringify({
        type: "approval.answer",
        requestId: approval.approval.requestId,
        commandHash: approval.approval.commandHash,
        decision: "approve",
        scope: "once",
      }),
    );
    await until(() => second.received.some((o) => o.type === "approval.resolved"));
    expect(second.received).toContainEqual({
      type: "approval.resolved",
      requestId: approval.approval.requestId,
      outcome: "approved",
    });
  }, 30_000);

  test("a full queue to an offline workstation refuses new commands and warns the browsers", async () => {
    const { registry, signIn, connect, startWorker } = await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    const { worker } = await startWorker(repo);
    const received: ClientOutput[] = [];
    const client = connect(await signIn());
    cleanups.push(() => client.close());
    client.addEventListener("message", (m) => received.push(JSON.parse(String(m.data))));
    await new Promise((resolve) => client.addEventListener("open", resolve));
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
    await until(() =>
      received.some((o) => o.type === "notice" && o.text.includes("queue to dev-1 is full")),
    );
    expect(received.filter((o) => o.type === "workstations").at(-1)).toMatchObject({
      workstations: [{ name: "dev-1", outbound: DEFAULT_QUEUE_LIMIT }],
    });
  });

  test("an approval pending when its worker restarts is withdrawn from the browsers", async () => {
    const { hub, registry, script, signIn, connect, startWorker } = await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    const { worker, relaunch } = await startWorker(repo);
    script([
      fauxAssistantMessage(
        fauxToolCall("create_session", {
          workstation: "dev-1",
          cwd: repo,
          prompt: "bash: git push origin fix:main",
        }),
      ),
      fauxAssistantMessage("Started s-1."),
    ]);
    const received: ClientOutput[] = [];
    const client = connect(await signIn());
    cleanups.push(() => client.close());
    client.addEventListener("message", (m) => received.push(JSON.parse(String(m.data))));
    await new Promise((resolve) => client.addEventListener("open", resolve));
    client.send(JSON.stringify({ type: "message", text: "push the fix to main" }));
    await until(() => received.some((o) => o.type === "approval"));
    const approval = received.find((o) => o.type === "approval");
    if (approval?.type !== "approval") {
      throw new Error("no approval received");
    }
    const { requestId, commandHash } = approval.approval;
    expect(hub.pendingApprovals()).toHaveLength(1);

    await worker.stop();
    await until(() => registry.workers.get("dev-1")?.online === false);
    relaunch();
    await until(() => registry.workers.get("dev-1")?.online === true, 15_000);

    await until(() => received.some((o) => o.type === "approval.resolved"));
    const resolved = received.find((o) => o.type === "approval.resolved");
    expect(resolved).toMatchObject({
      requestId,
      outcome: expect.stringMatching(/cancelled|interrupted/),
    });
    expect(hub.pendingApprovals()).toEqual([]);

    client.send(
      JSON.stringify({
        type: "approval.answer",
        requestId,
        commandHash,
        decision: "approve",
        scope: "once",
      }),
    );
    await until(() =>
      received.some((o) => o.type === "error" && o.text.includes("no longer pending")),
    );
  }, 30_000);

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

function openTerminal(port: number, token: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/terminal`, {
    headers: { Authorization: `Bearer ${token}` },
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
  "approval.answer": {
    type: "approval.answer",
    requestId: "r-1",
    commandHash: "0".repeat(64),
    decision: "approve",
    scope: "once",
  },
  "approval.revoke": { type: "approval.revoke", publicKey: "k", ruleId: "rule", sessionId: null },
  "workstation.decide": { type: "workstation.decide", publicKey: "k", decision: "approve" },
  "session.send": { type: "session.send", sessionId: "s-1", text: "hi", delivery: "steer" },
  "session.abort": { type: "session.abort", sessionId: "s-1" },
  feedback: { type: "feedback", id: 1, rating: "up" },
  "policy.approve": {
    type: "policy.approve",
    workstation: "dev-1",
    from: "0".repeat(64),
    to: "1".repeat(64),
  },
  "session.follow": { type: "session.follow", sessionId: "s-1" },
  "waiting.cancel": { type: "waiting.cancel", id: "w-1" },
  "proposal.apply": { type: "proposal.apply", id: "0a1b2c", hash: "0".repeat(64) },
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

  test("removing the passkey that created a token revokes it; a recovery revokes them all", async () => {
    const hub = await startHub();
    const cookie = await hub.signIn();
    const first = hub.passkeys[0] as SoftPasskey;
    const asOwner = { Cookie: cookie };
    const confirm = async (session: string, passkey: SoftPasskey) => {
      const options = await ceremony(hub.post("/auth/confirm/options", {}, { Cookie: session }));
      await hub.post(
        "/auth/confirm",
        { response: passkey.authenticate(options) },
        { Cookie: session },
      );
    };
    await confirm(cookie, first);
    const addOptions = await ceremony(hub.post("/auth/passkeys/options", {}, asOwner));
    const second = new SoftPasskey(hub.origin);
    await hub.post("/auth/passkeys", { response: second.register(addOptions) }, asOwner);
    const loginOptions = await ceremony(hub.post("/auth/login/options", {}));
    const login = await hub.post("/auth/login", { response: second.authenticate(loginOptions) });
    const phone = login.headers.get("set-cookie")?.split(";")[0] ?? "";

    await confirm(phone, second);
    const byPhone = (await (
      await hub.post("/auth/terminals", { name: "phone" }, { Cookie: phone })
    ).json()) as { token: string };
    const { body: byLaptop } = await createTerminal(hub, cookie, "laptop");
    const phoneTerminal = openTerminal(hub.port, byPhone.token);
    const laptopTerminal = openTerminal(hub.port, byLaptop.token);
    await Promise.all([phoneTerminal.opened, laptopTerminal.opened]);

    await confirm(cookie, first);
    const removed = await fetch(new URL(`/auth/passkeys/${second.id}`, hub.server.url), {
      method: "DELETE",
      headers: { Origin: hub.origin, Cookie: cookie },
    });
    expect(removed.status).toBe(204);
    expect(await phoneTerminal.closed).toBe(CLOSE_REVOKED);
    expect(hub.terminals.list().map((t) => t.name)).toEqual(["laptop"]);

    hub.auth.issueRecoveryToken();
    const setupToken = hub.auth.setupToken ?? "";
    const options = await ceremony(hub.post("/auth/register/options", { setupToken }));
    const recovered = await hub.post("/auth/register", {
      setupToken,
      response: new SoftPasskey(hub.origin).register(options),
    });
    expect(recovered.status).toBe(204);
    expect(await laptopTerminal.closed).toBe(CLOSE_REVOKED);
    expect(hub.terminals.list()).toEqual([]);
  });

  test("a terminal connects with its token in a header only, and never signs in a browser", async () => {
    const hub = await startHub();
    const cookie = await hub.signIn();
    const { body } = await createTerminal(hub, cookie);
    const refused = openTerminal(hub.port, "pilot_t_wrong");
    expect(await refused.closed).not.toBe(1000);
    const inUrl = new WebSocket(`ws://127.0.0.1:${hub.port}/terminal?token=${body.token}`);
    expect(
      await new Promise<boolean>((resolve) => {
        inUrl.addEventListener("open", () => resolve(true));
        inUrl.addEventListener("close", () => resolve(false));
      }),
    ).toBe(false);
    const asTerminal = { Authorization: `Bearer ${body.token}` };
    expect(
      (await fetch(new URL("/auth/passkeys", hub.server.url), { headers: asTerminal })).status,
    ).toBe(401);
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

  test("the hub refuses every input of a terminal but following and messaging a session, and applying a proposal", async () => {
    const hub = await startHub();
    const cookie = await hub.signIn();
    const { body } = await createTerminal(hub, cookie);
    const calls: string[] = [];
    hub.hub.receive = () => calls.push("receive");
    hub.hub.answerApproval = () => calls.push("answerApproval");
    hub.hub.revokeGrant = () => calls.push("revokeGrant") > 0;
    hub.hub.cancelWaiting = () => calls.push("cancelWaiting") > 0;
    hub.hub.rate = () => calls.push("rate");
    hub.hub.approvePolicy = () => calls.push("approvePolicy");
    hub.hub.follow = () => calls.push("follow");
    hub.hub.sendToSession = () => calls.push("sendToSession");
    hub.hub.applyProposal = () => calls.push("applyProposal");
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
      if (TERMINAL_INPUTS.has(input.type)) {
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
    expect(calls).toEqual(["sendToSession", "follow", "applyProposal"]);
  });

  test("a proposal applies on the hash it showed, from the web and from a terminal", async () => {
    const hub = await startHub();
    const cookie = await hub.signIn();
    const waitFor = (id: string) => {
      const added = hub.hub.waiting.add({
        workstations: ["dev-9"],
        project: null,
        cwd: "/srv/repos/app",
        prompt: `later ${id}`,
        label: id,
        readOnly: false,
        conversation: null,
      });
      if (!added.ok) {
        throw new Error(added.error);
      }
      const proposal = hub.hub.proposals.propose({ kind: "waiting.cancel", id: added.value.id });
      if (!proposal.ok) {
        throw new Error(proposal.error);
      }
      return proposal.value;
    };
    const received: ClientOutput[] = [];
    const client = hub.connect(cookie);
    cleanups.push(() => client.close());
    client.addEventListener("message", (message) =>
      received.push(JSON.parse(String(message.data))),
    );
    await until(() => received.some((output) => output.type === "proposals"));
    const fromWeb = waitFor("web");
    await until(() =>
      received.some((o) => o.type === "proposals" && o.proposals.some((p) => p.id === fromWeb.id)),
    );
    client.send(JSON.stringify({ type: "proposal.apply", id: fromWeb.id, hash: "0".repeat(64) }));
    await until(() => received.some((o) => o.type === "error"));
    expect(hub.hub.waiting.list()).toHaveLength(1);
    client.send(JSON.stringify({ type: "proposal.apply", id: fromWeb.id, hash: fromWeb.hash }));
    await until(() => hub.hub.waiting.list().length === 0);

    const { body } = await createTerminal(hub, cookie);
    const terminal = openTerminal(hub.port, body.token);
    cleanups.push(() => terminal.socket.close());
    await terminal.opened;
    const fromTerminal = waitFor("terminal");
    await until(() =>
      terminal.received.some(
        (o) => o.type === "proposals" && o.proposals.some((p) => p.id === fromTerminal.id),
      ),
    );
    terminal.socket.send(
      JSON.stringify({ type: "proposal.apply", id: fromTerminal.id, hash: fromTerminal.hash }),
    );
    await until(() => hub.hub.waiting.list().length === 0);
    await until(() => terminal.received.some((o) => o.type === "notice"));
    expect(terminal.received.findLast((o) => o.type === "notice")).toEqual({
      type: "notice",
      text: `Applied proposal ${fromTerminal.id}: Cancel the waiting request "terminal" (${fromTerminal.change.kind === "waiting.cancel" ? fromTerminal.change.id : ""}).`,
    });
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

describe("proposals", () => {
  test("only a browser hands the hub a passkey confirmation, fresh and spent once", async () => {
    const hub = await startHub();
    const cookie = await hub.signIn();
    const confirms: (() => boolean)[] = [];
    const calls: ("web" | "terminal")[] = [];
    hub.hub.applyProposal = (_conversation, _answer, confirm) => {
      if (confirm) {
        confirms.push(confirm);
      }
      calls.push(confirm ? "web" : "terminal");
    };
    const apply = JSON.stringify({ type: "proposal.apply", id: "3f9a01", hash: "9".repeat(64) });

    const { body } = await createTerminal(hub, cookie);
    const terminal = openTerminal(hub.port, body.token);
    cleanups.push(() => terminal.socket.close());
    await terminal.opened;
    terminal.socket.send(apply);
    await until(() => calls.length === 1);
    expect(calls).toEqual(["terminal"]);

    const client = hub.connect(cookie);
    cleanups.push(() => client.close());
    await new Promise((resolve) => client.addEventListener("open", resolve));
    client.send(apply);
    await until(() => confirms.length === 1);
    // The terminal token above spent the only assertion made so far.
    expect(confirms[0]?.()).toBe(false);

    const asOwner = { Cookie: cookie };
    const proposal = { proposal: "9".repeat(64) };
    const options = await ceremony(hub.post("/auth/confirm/options", proposal, asOwner));
    const passkey = hub.passkeys[0] as SoftPasskey;
    await hub.post(
      "/auth/confirm",
      { response: passkey.authenticate(options), ...proposal },
      asOwner,
    );
    client.send(apply);
    await until(() => confirms.length === 2);
    expect(confirms[1]?.()).toBe(true);
    expect(confirms[1]?.()).toBe(false);
  });
});

describe("changes that widen what agents can do", () => {
  // A browser signed in as the owner, with what the hub sent it.
  async function owner(hub: Hub_) {
    const cookie = await hub.signIn();
    const received: ClientOutput[] = [];
    const client = hub.connect(cookie);
    cleanups.push(() => client.close());
    client.addEventListener("message", (message) =>
      received.push(JSON.parse(String(message.data))),
    );
    await new Promise((resolve) => client.addEventListener("open", resolve));
    // For the proposal of that hash, or for the passkeys and tokens when none is given.
    const confirm = async (hash?: string) => {
      const asOwner = { Cookie: cookie };
      const purpose = hash === undefined ? {} : { proposal: hash };
      const options = await ceremony(hub.post("/auth/confirm/options", purpose, asOwner));
      const passkey = hub.passkeys[0] as SoftPasskey;
      await hub.post(
        "/auth/confirm",
        { response: passkey.authenticate(options), ...purpose },
        asOwner,
      );
    };
    const errors = () => received.filter((o) => o.type === "error").map((o) => o.text);
    return { cookie, client, received, confirm, errors };
  }

  function proposed(hub: Hub_, change: unknown) {
    const result = hub.hub.proposals.propose(change);
    if (!result.ok) {
      throw new Error(result.error);
    }
    expect(result.value.class).toBe("passkey");
    return result.value;
  }

  test("a widening change applies only after a fresh passkey, never from a terminal or Discord", async () => {
    const hub = await startHub();
    const browser = await owner(hub);
    const proposal = proposed(hub, { kind: "terminal.create", name: "laptop" });
    const apply = { type: "proposal.apply", id: proposal.id, hash: proposal.hash };
    const count = () => hub.db.terminals().length;

    browser.client.send(JSON.stringify(apply));
    await until(() => browser.errors().some((e) => e.startsWith("Confirm with your passkey")));
    expect(count()).toBe(0);

    const discord: string[] = [];
    hub.hub.applyProposal(
      {
        id: "discord:owner",
        channel: "discord",
        capabilities: { live: false },
        send: (output) => {
          if (output.type === "error") {
            discord.push(output.text);
          }
        },
      } as Parameters<Hub["applyProposal"]>[0],
      { id: proposal.id, hash: proposal.hash },
    );
    expect(discord[0]).toStartWith("Confirm with your passkey");
    expect(count()).toBe(0);

    await browser.confirm(proposal.hash);
    browser.client.send(JSON.stringify(apply));
    await until(() => browser.received.some((o) => o.type === "terminal.created"));
    expect(count()).toBe(1);
    const created = browser.received.find((o) => o.type === "terminal.created");
    expect(created).toMatchObject({ proposal: proposal.id, name: "laptop" });
    await until(() =>
      browser.received.some(
        (o) => o.type === "proposal.resolved" && o.id === proposal.id && o.outcome === "applied",
      ),
    );
    // The token is shown to this browser once and never written to the conversation.
    const token = created?.type === "terminal.created" ? created.token : "";
    expect(JSON.stringify(hub.db.recent(50))).not.toContain(token);

    // The token's terminal cannot apply one either, even after the owner's passkey.
    const second = proposed(hub, { kind: "terminal.create", name: "desk" });
    const terminal = openTerminal(hub.port, token);
    cleanups.push(() => terminal.socket.close());
    await terminal.opened;
    await browser.confirm(second.hash);
    terminal.socket.send(
      JSON.stringify({ type: "proposal.apply", id: second.id, hash: second.hash }),
    );
    await until(() =>
      terminal.received.some(
        (o) => o.type === "error" && o.text.startsWith("Confirm with your passkey"),
      ),
    );
    expect(count()).toBe(1);
  });

  test("a confirmation is spent by one change: the next one asks for the passkey again", async () => {
    const hub = await startHub();
    const browser = await owner(hub);
    const first = proposed(hub, { kind: "terminal.create", name: "one" });
    const second = proposed(hub, { kind: "terminal.create", name: "two" });
    await browser.confirm(first.hash);
    browser.client.send(JSON.stringify({ type: "proposal.apply", id: first.id, hash: first.hash }));
    await until(() => hub.db.terminals().length === 1);
    browser.client.send(
      JSON.stringify({ type: "proposal.apply", id: second.id, hash: second.hash }),
    );
    await until(() => browser.errors().some((e) => e.startsWith("Confirm with your passkey")));
    expect(hub.db.terminals().map((t) => t.name)).toEqual(["one"]);
    expect(hub.hub.proposals.get(second.id)).toBeDefined();
  });

  test("a confirmation made for one proposal applies no other, nor a passkey change", async () => {
    const hub = await startHub();
    const browser = await owner(hub);
    const a = proposed(hub, { kind: "terminal.create", name: "a" });
    const b = proposed(hub, { kind: "terminal.create", name: "b" });
    // The authenticator signs the proposal's hash with the challenge.
    const options = await ceremony(
      hub.post("/auth/confirm/options", { proposal: a.hash }, { Cookie: browser.cookie }),
    );
    expect(Buffer.from(options.challenge, "base64url").toString("utf8")).toEndWith(a.hash);
    await browser.confirm(a.hash);
    browser.client.send(JSON.stringify({ type: "proposal.apply", id: b.id, hash: b.hash }));
    await until(() => browser.errors().some((e) => e.startsWith("Confirm with your passkey")));
    expect(hub.db.terminals()).toEqual([]);

    // A confirmation made for a proposal changes no passkey and creates no token by hand; one
    // made for none applies no proposal.
    await browser.confirm(a.hash);
    const asOwner = { Cookie: browser.cookie };
    expect((await hub.post("/auth/passkeys/options", {}, asOwner)).status).toBe(403);
    expect((await hub.post("/auth/terminals", { name: "by hand" }, asOwner)).status).toBe(403);
    await browser.confirm();
    browser.client.send(JSON.stringify({ type: "proposal.apply", id: a.id, hash: a.hash }));
    await until(
      () => browser.errors().filter((e) => e.startsWith("Confirm with your passkey")).length === 2,
    );
    expect(hub.db.terminals()).toEqual([]);

    await browser.confirm(b.hash);
    browser.client.send(JSON.stringify({ type: "proposal.apply", id: b.id, hash: b.hash }));
    await until(() => hub.db.terminals().length === 1);
    expect(hub.db.terminals()[0]?.name).toBe("b");
  });

  test("the link sent to the channel opens the page and applies nothing", async () => {
    const hub = await startHub();
    const browser = await owner(hub);
    const proposal = proposed(hub, { kind: "terminal.create", name: "laptop" });
    const link = new URL(`/#proposal/${proposal.id}`, hub.server.url);
    expect((await fetch(link)).status).toBe(200);
    expect((await fetch(link, { headers: { Cookie: browser.cookie } })).status).toBe(200);
    expect(hub.hub.proposals.get(proposal.id)).toBeDefined();
    expect(hub.db.terminals()).toEqual([]);
  });

  test("a workstation the agent proposes to accept connects once the passkey confirms", async () => {
    const hub = await startHub();
    const browser = await owner(hub);
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    const { identity } = await hub.startWorker(repo, { approve: false, name: "orion" });
    const code = hub.workstations.list().find((w) => w.publicKey === identity.publicKey)?.code;
    const proposal = proposed(hub, { kind: "workstation.accept", code });
    expect(proposal.summary).toContain("orion");

    await browser.confirm(proposal.hash);
    browser.client.send(
      JSON.stringify({ type: "proposal.apply", id: proposal.id, hash: proposal.hash }),
    );
    await until(() => hub.registry.workers.get("orion")?.online === true, 10_000);
  });

  test("a passkey the agent proposes to remove goes once the passkey confirms", async () => {
    const hub = await startHub();
    const browser = await owner(hub);
    const asOwner = { Cookie: browser.cookie };
    await browser.confirm();
    const addOptions = await ceremony(hub.post("/auth/passkeys/options", {}, asOwner));
    const second = new SoftPasskey(hub.origin);
    await hub.post("/auth/passkeys", { response: second.register(addOptions) }, asOwner);
    // Adding it took a confirmation of its own, which must not carry over to the removal.
    hub.auth.takeConfirmation(hub.auth.sessionId(browser.cookie) ?? "");
    const removed = second.id;
    const proposal = proposed(hub, { kind: "passkey.remove", id: removed });
    browser.client.send(
      JSON.stringify({ type: "proposal.apply", id: proposal.id, hash: proposal.hash }),
    );
    await until(() => browser.errors().some((e) => e.startsWith("Confirm with your passkey")));
    expect(hub.auth.passkeyList()).toHaveLength(2);

    await browser.confirm(proposal.hash);
    browser.client.send(
      JSON.stringify({ type: "proposal.apply", id: proposal.id, hash: proposal.hash }),
    );
    await until(() => hub.auth.passkeyList().length === 1);
    expect(hub.auth.passkeyList()[0]?.id).not.toBe(removed);
    expect(hub.hub.proposals.propose({ kind: "passkey.remove", id: "nope" }).ok).toBe(false);
  });

  test("a loosened policy and a new backup recipient apply only with the passkey, the loosening at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-lot-config-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const configFile = join(dir, "hub.yaml");
    const recipient = (c: string) => `age1${c.repeat(58)}`;
    writeFileSync(configFile, `backup:\n  directory: ${dir}\n  recipient: ${recipient("q")}\n`);
    const hub = await startHub({ configFile });
    const policyFile = join(hub.memory.dir, "policy.yaml");
    writeFileSync(
      policyFile,
      "base:\n  rules:\n    - id: docker\n      command: docker\n      description: run docker\n",
    );
    hub.hub.policies.configure(PolicyFile.parse({ base: { rules: [DOCKER_RULE] } }), [], "v1");
    const browser = await owner(hub);
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    const { worker } = await hub.startWorker(repo);
    const rules = () => worker.policy.current.policy.base.rules.map((r) => r.id);
    await until(() => rules().length === 1);

    const backup = proposed(hub, {
      kind: "config",
      section: "backup",
      value: { directory: dir, recipient: recipient("z") },
    });
    browser.client.send(
      JSON.stringify({ type: "proposal.apply", id: backup.id, hash: backup.hash }),
    );
    await until(() => browser.errors().some((e) => e.startsWith("Confirm with your passkey")));
    expect(readFileSync(configFile, "utf8")).toContain(recipient("q"));

    const loosen = proposed(hub, { kind: "policy", scope: { kind: "base" }, value: null });
    expect(loosen.policies.map((p) => p.workstation)).toEqual(["dev-1"]);
    await browser.confirm(loosen.hash);
    browser.client.send(
      JSON.stringify({ type: "proposal.apply", id: loosen.id, hash: loosen.hash }),
    );
    await until(() => rules().length === 0, 10_000);
    expect(readFileSync(policyFile, "utf8")).not.toContain("docker");
    expect(hub.hub.policies.pending()).toEqual([]);
    expect(browser.errors().filter((e) => !e.startsWith("Confirm with your passkey"))).toEqual([]);
  });
});
