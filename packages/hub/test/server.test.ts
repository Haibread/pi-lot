import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ClientOutput } from "@pi-lot/protocol";
import { Worker } from "@pi-lot/worker";
import { Hub } from "../src/hub.ts";
import { startServer, tokenMatches } from "../src/server.ts";
import { Registry, scriptedAgent, sequentialIds } from "./support.ts";

const TOKEN = "test-token-0123456789";
const FAKE_PI = join(import.meta.dir, "..", "..", "worker", "test", "fixtures", "fake-pi.ts");

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function startHub() {
  const registry = new Registry(sequentialIds());
  const scripted = await scriptedAgent(registry);
  const hub = new Hub({ registry, agent: scripted.agent });
  const server = startServer({ hub, host: "127.0.0.1", port: 0, workerToken: TOKEN });
  cleanups.push(() => server.stop(true));
  return { registry, hub, server, ...scripted };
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

  test("rejects a worker with a wrong token and a client from another origin", async () => {
    const { server } = await startHub();
    const worker = await fetch(new URL("/worker", server.url), {
      headers: { Authorization: "Bearer wrong", Upgrade: "websocket" },
    });
    expect(worker.status).toBe(401);
    const client = await fetch(new URL("/client", server.url), {
      headers: { Origin: "https://evil.example", Upgrade: "websocket" },
    });
    expect(client.status).toBe(403);
  });

  test("routes a chat message to a worker session and announces its end", async () => {
    const { registry, server, script } = await startHub();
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
    const client = new WebSocket(`ws://${server.hostname}:${server.port}/client`, {
      headers: { Origin: server.url.origin },
    });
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
    const { registry, server, script, prompts } = await startHub();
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
    const client = new WebSocket(`ws://${server.hostname}:${server.port}/client`, {
      headers: { Origin: server.url.origin },
    });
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
