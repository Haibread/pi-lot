import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ApprovalRequest, HubCommand, WorkerEvent } from "@pi-lot/protocol";
import { type Agent, createHubAgent } from "../src/agent.ts";
import { Archive } from "../src/archive.ts";
import { Memory } from "../src/memory.ts";
import { Registry } from "../src/registry.ts";
import { Router } from "../src/routing.ts";
import { Store } from "../src/store.ts";

export interface ScriptedAgent {
  agent: Agent;
  archive: Archive;
  store: Store;
  memory: Memory;
  prompts: string[];
  router: Router;
  script: (steps: FauxResponseStep[]) => void;
}

export async function scriptedAgent(
  registry: Registry,
  router = new Router(registry),
  memoryDir?: string,
  store = new Store(":memory:"),
  onToolCall?: (name: string, args: unknown) => void,
): Promise<ScriptedAgent> {
  const archive = new Archive(store);
  const dir = mkdtempSync(join(tmpdir(), "pi-lot-hub-test-"));
  const memory = await Memory.open(memoryDir ?? join(dir, "memory"));
  const faux = fauxProvider();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: join(dir, "models.json"),
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const agent = await createHubAgent({
    router,
    memory,
    archive,
    cwd: dir,
    modelRuntime,
    model: faux.getModel(),
    ...(onToolCall ? { onToolCall } : {}),
  });
  const prompts: string[] = [];
  return {
    archive,
    store,
    memory,
    prompts,
    router,
    script: (steps) =>
      faux.setResponses(
        steps.map((step) => (context, options, state, model) => {
          const last = context.messages.at(-1);
          if (last?.role === "user") {
            const content = last.content;
            prompts.push(
              typeof content === "string"
                ? content
                : content.map((part) => ("text" in part ? part.text : "")).join(""),
            );
          }
          return typeof step === "function" ? step(context, options, state, model) : step;
        }),
      ),
    agent,
  };
}

export function fakeWorker(
  registry: Registry,
  hello: Partial<WorkerEvent<"worker.hello">["body"]> = {},
): HubCommand[] {
  const sent: HubCommand[] = [];
  registry.connectWorker(
    { name: "dev-1", allowedDirs: ["/srv/repos"], piVersion: "1.7.0", sessions: [], ...hello },
    (command) => {
      sent.push(command);
      return true;
    },
  );
  return sent;
}

export function sequentialIds(): () => string {
  let n = 0;
  return () => `s-${++n}`;
}

export { Registry };

export function approvalRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    requestId: "apr-1",
    sessionId: "s-1",
    tool: "bash",
    command: "git push origin fix:main",
    cwd: "/srv/repos/app",
    rule: { id: "protected-push", description: "push to a protected branch" },
    sensitive: true,
    scopes: ["once"],
    commandHash: "a".repeat(64),
    requestedAt: "2026-11-28T12:00:00.000Z",
    ...overrides,
  };
}
