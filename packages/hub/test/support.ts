import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ApprovalRequest, HubCommand, WorkerEvent } from "@pi-lot/protocol";
import { type Agent, createHubAgent } from "../src/agent.ts";
import { Archive } from "../src/archive.ts";
import type { Attachment } from "../src/channel.ts";
import { Memory } from "../src/memory.ts";
import type { Proposals } from "../src/proposals.ts";
import { Registry } from "../src/registry.ts";
import { Router } from "../src/routing.ts";
import type { AudioClip, Speech } from "../src/speech.ts";
import { Store } from "../src/store.ts";
import { Voice } from "../src/voice.ts";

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
  proposals?: Proposals,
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
    ...(proposals ? { proposals } : {}),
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

// A speech API that answers from memory, and a fetch that serves the audio of any https URL.
export function fakeVoice(transcript = "what runs on dev-1?") {
  const heard: AudioClip[] = [];
  const spoken: string[] = [];
  const fail = { transcribe: false, synthesize: false };
  const speech: Speech = {
    transcribe: async (clip) => {
      if (fail.transcribe) {
        throw new Error("speech API down");
      }
      heard.push(clip);
      return transcript;
    },
    synthesize: async (text) => {
      if (fail.synthesize) {
        throw new Error("speech API down");
      }
      spoken.push(text);
      return { name: "reply.mp3", contentType: "audio/mpeg", data: new Uint8Array([1, 2, 3]) };
    },
  };
  const fetched: string[] = [];
  const fetchAudio = async (url: string) => {
    fetched.push(url);
    return new Response(new Uint8Array([9, 9, 9]));
  };
  const voice = new Voice({ speech, fetch: fetchAudio });
  return { voice, heard, spoken, fetched, fail };
}

export const VOICE_NOTE: Attachment = {
  kind: "voice",
  name: "voice-message.ogg",
  contentType: "audio/ogg",
  url: "https://cdn.discordapp.com/attachments/1/2/voice-message.ogg",
  size: 3,
  seconds: 4,
};
