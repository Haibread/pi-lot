import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkerEvent } from "@pi-lot/protocol";
import { Approvals } from "../src/approvals.ts";
import { WorkerPolicy } from "../src/policy-state.ts";
import { PiRpc } from "../src/rpc.ts";
import { Sessions } from "../src/sessions.ts";
import { WorkerStore } from "../src/store.ts";
import { EXTENSION_PATH } from "../src/worker.ts";

const pi = Bun.which("pi");
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

interface ChatMessage {
  role: string;
  content?: unknown;
}

function chunk(delta: unknown, finishReason: string | null = null): string {
  const body = {
    id: "fake",
    object: "chat.completion.chunk",
    created: 0,
    model: "fake-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return `data: ${JSON.stringify(body)}\n\n`;
}

// An OpenAI-compatible endpoint that asks for one bash call, chosen from the user's messages,
// then repeats what the tool returned.
function fakeModel(commandFor: (userText: string) => string) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { messages } = (await request.json()) as { messages: ChatMessage[] };
      const command = commandFor(
        JSON.stringify(messages.filter((message) => message.role === "user")),
      );
      const toolResult = messages.findLast((message) => message.role === "tool");
      const events = toolResult
        ? [
            chunk({
              role: "assistant",
              content: `tool said: ${JSON.stringify(toolResult.content)}`,
            }),
            chunk({}, "stop"),
          ]
        : [
            chunk({
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "bash", arguments: JSON.stringify({ command }) },
                },
              ],
            }),
            chunk({}, "tool_calls"),
          ];
      return new Response(`${events.join("")}data: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
}

function agentDirFor(model: ReturnType<typeof fakeModel>): string {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-lot-agent-"));
  cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fake: {
          baseUrl: `${model.url.href}v1`,
          api: "openai-completions",
          apiKey: "not-a-key",
          models: [{ id: "fake-model" }],
        },
      },
    }),
  );
  return agentDir;
}

const OFFLINE_ARGS = [
  "--model",
  "fake/fake-model",
  "--offline",
  "--no-skills",
  "--no-context-files",
];

async function firstPending(approvals: Approvals) {
  for (let i = 0; i < 300 && approvals.pending().length === 0; i++) {
    await Bun.sleep(50);
  }
  return approvals.pending()[0];
}

describe.skipIf(pi === null)("the interception extension inside the pinned pi", () => {
  test("holds pi's bash call until the user answers, and blocks it on deny", async () => {
    const model = fakeModel(() => "git push origin main");
    cleanups.push(() => model.stop(true));
    const agentDir = agentDirFor(model);

    const events: WorkerEvent[] = [];
    const approvals = new Approvals({
      policy: new WorkerPolicy({ name: "dev-1" }),
      currentBranch: async () => "pi-lot/s-1",
      emit: (event) => events.push(event),
    });
    approvals.start();
    cleanups.push(() => approvals.stop());
    const gate = approvals.register("s-1", agentDir);

    const rpc = PiRpc.start({
      bin: pi ?? "pi",
      cwd: agentDir,
      args: [
        "--agent-dir",
        agentDir,
        ...OFFLINE_ARGS,
        "--no-session",
        "-e",
        EXTENSION_PATH,
        "--no-approve",
      ],
      env: { PI_LOT_APPROVAL_URL: gate.url, PI_LOT_APPROVAL_TOKEN: gate.token },
    });
    cleanups.push(() => rpc.stop());
    const settled = new Promise<void>((resolve) =>
      rpc.onEvent((event) => {
        if (event.type === "agent_settled") {
          resolve();
        }
      }),
    );

    expect(await rpc.command({ type: "prompt", message: "push it" })).toMatchObject({
      success: true,
    });
    const request = await firstPending(approvals);
    expect(request).toMatchObject({ tool: "bash", command: "git push origin main" });
    if (!request) {
      return;
    }
    approvals.answer({ ...request, decision: "deny", scope: "once" });
    await settled;

    const last = await rpc.command({ type: "get_last_assistant_text" });
    expect(JSON.stringify(last)).toContain("The user denied this command.");
    expect(events.map((event) => event.type)).toEqual(["approval.requested", "approval.resolved"]);
  }, 60_000);

  test("holds the push of a pi the session starts itself, as a request of the session", async () => {
    const model = fakeModel((userText) =>
      userText.includes("push it")
        ? "git push origin main"
        : `pi -p --no-extensions --no-session ${OFFLINE_ARGS.join(" ")} 'push it'`,
    );
    cleanups.push(() => model.stop(true));
    const agentDir = agentDirFor(model);
    const stateDir = mkdtempSync(join(tmpdir(), "pi-lot-state-"));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));

    const events: WorkerEvent[] = [];
    const approvals = new Approvals({
      policy: new WorkerPolicy({ name: "dev-1" }),
      currentBranch: async () => "pi-lot/parent",
      emit: (event) => events.push(event),
    });
    approvals.start();
    cleanups.push(() => approvals.stop());
    const sessions = new Sessions({
      piBin: pi ?? "pi",
      allowedDirs: [agentDir],
      worktreeRoot: join(agentDir, "worktrees"),
      extensionPath: EXTENSION_PATH,
      binDir: join(stateDir, "bin"),
      approvals,
      store: new WorkerStore(":memory:"),
      emit: (event) => events.push(event),
      startPi: (options) =>
        PiRpc.start({
          ...options,
          args: [...options.args, "--agent-dir", agentDir, ...OFFLINE_ARGS],
        }),
    });
    cleanups.push(() => sessions.stopAll());

    await sessions.create({ sessionId: "parent", cwd: agentDir, prompt: "delegate the push" });
    const request = await firstPending(approvals);
    expect(request).toMatchObject({
      sessionId: "parent",
      tool: "bash",
      command: "git push origin main",
    });
    if (!request) {
      return;
    }
    approvals.answer({ ...request, decision: "deny", scope: "once" });
    for (let i = 0; i < 300 && !events.some((event) => event.type === "session.finished"); i++) {
      await Bun.sleep(50);
    }
    const finished = events.find((event) => event.type === "session.finished");
    expect(JSON.stringify(finished)).toContain("The user denied this command.");
  }, 60_000);
});
