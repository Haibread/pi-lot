import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ClientOutput } from "@pi-lot/protocol";
import { Worker } from "@pi-lot/worker";
import { Auth } from "../src/auth.ts";
import { Hub } from "../src/hub.ts";
import { startServer, tokenMatches } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { SoftPasskey } from "./authenticator.ts";
import { Registry, scriptedAgent, sequentialIds } from "./support.ts";

const TOKEN = "test-token-0123456789";
const FAKE_PI = join(import.meta.dir, "..", "..", "worker", "test", "fixtures", "fake-pi.ts");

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

async function startHub() {
  const registry = new Registry(sequentialIds());
  const scripted = await scriptedAgent(registry);
  const hub = new Hub({ registry, agent: scripted.agent });
  const port = freePort();
  const origin = `http://localhost:${port}`;
  const store = new Store(":memory:");
  const auth = new Auth({ store, origin, rpID: "localhost" });
  const server = startServer({
    hub,
    auth,
    host: "127.0.0.1",
    port,
    publicOrigin: origin,
    workerToken: TOKEN,
  });
  cleanups.push(() => {
    server.stop(true);
    store.close();
  });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(new URL(path, server.url), {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  // Registers a software passkey through the real HTTP routes and returns the session cookie.
  const signIn = async (): Promise<string> => {
    const setupToken = auth.setupToken ?? "";
    const optionsResponse = await post("/auth/register/options", { setupToken });
    const options = (await optionsResponse.json()) as { challenge: string };
    const passkey = new SoftPasskey(origin);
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
  return { registry, hub, server, auth, origin, post, signIn, connect, ...scripted };
}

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

describe("tokenMatches", () => {
  test("accepts the bearer token only", () => {
    expect(tokenMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches("Bearer nope", TOKEN)).toBe(false);
    expect(tokenMatches(TOKEN, TOKEN)).toBe(false);
    expect(tokenMatches(null, TOKEN)).toBe(false);
  });
});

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

  test("rejects a worker with a wrong token", async () => {
    const { server } = await startHub();
    const worker = await fetch(new URL("/worker", server.url), {
      headers: { Authorization: "Bearer wrong", Upgrade: "websocket" },
    });
    expect(worker.status).toBe(401);
  });

  test("routes a chat message to a worker session and announces its end", async () => {
    const { registry, server, script, signIn, connect } = await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));

    const worker = new Worker(
      {
        hubUrl: `ws://${server.hostname}:${server.port}/worker`,
        token: TOKEN,
        name: "dev-1",
        allowedDirs: [repo],
        piBin: FAKE_PI,
        worktreeDir: join(repo, ".worktrees"),
        logLevel: "info",
        logFormat: "text",
      },
      "1.7.0",
    );
    worker.start();
    cleanups.push(() => worker.stop());
    await until(() => registry.workers.get("dev-1")?.online === true);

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
    expect(received).toEqual([
      { type: "reply", text: "Started s-1 on dev-1." },
      { type: "notice", text: "Session s-1 on dev-1 finished." },
    ]);
    expect(registry.sessions.get("s-1")?.status).toBe("idle");
  });

  test("an approval travels from the session to the browser and its answer back, past the LLM", async () => {
    const { registry, server, script, prompts, signIn, connect } = await startHub();
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-e2e-"));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));
    const worker = new Worker(
      {
        hubUrl: `ws://${server.hostname}:${server.port}/worker`,
        token: TOKEN,
        name: "dev-1",
        allowedDirs: [repo],
        piBin: FAKE_PI,
        worktreeDir: join(repo, ".worktrees"),
        logLevel: "info",
        logFormat: "text",
      },
      "1.7.0",
    );
    worker.start();
    cleanups.push(() => worker.stop());
    await until(() => registry.workers.get("dev-1")?.online === true);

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
});
