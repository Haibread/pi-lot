// Routing evaluations: replays each case of a file against the hub's agent, over fake
// workstations, and compares the first routing decision with the one the case expects. Run by
// hand with `task eval`, against the configured model; nothing here reaches a real workstation.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { WorkstationName } from "@pi-lot/protocol";
import { z } from "zod";
import { type Agent, createHubAgent } from "./agent.ts";
import { Archive } from "./archive.ts";
import type { Conversation } from "./channel.ts";
import { WEB_CAPABILITIES } from "./channels/web.ts";
import { Hub } from "./hub.ts";
import { Memory } from "./memory.ts";
import { Registry } from "./registry.ts";
import { Router } from "./routing.ts";
import { loadRules, Project } from "./settings.ts";
import { Store } from "./store.ts";

export const DECISION_TOOLS = ["create_session", "send_to_session", "abort_session"] as const;
export type DecisionTool = (typeof DECISION_TOOLS)[number];

const Scalar = z.union([z.string(), z.number(), z.boolean()]);

const FakeWorkstation = z.strictObject({
  name: WorkstationName,
  online: z.boolean().default(true),
  allowedDirs: z.array(z.string().min(1)).default(["/srv/repos"]),
});

const FakeSession = z.strictObject({
  id: z.string().min(1),
  workstation: WorkstationName,
  cwd: z.string().min(1),
  status: z.enum(["running", "idle"]).default("idle"),
  label: z.string().min(1).optional(),
  result: z.string().optional(),
});

export const Case = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  message: z.string().min(1),
  state: z
    .strictObject({
      workstations: z.array(FakeWorkstation).default([]),
      projects: z.array(Project).default([]),
      sessions: z.array(FakeSession).default([]),
    })
    .default({ workstations: [], projects: [], sessions: [] }),
  expect: z.strictObject({
    // The first of create_session, send_to_session and abort_session the agent calls; none when
    // it answers or asks a question instead.
    tool: z.enum([...DECISION_TOOLS, "none"]),
    // Arguments that must equal these; the others are free.
    args: z.record(z.string(), Scalar).default({}),
  }),
});
export type Case = z.infer<typeof Case>;

export type CaseFile = Case[];

export function parseCases(text: string, source = "cases"): CaseFile {
  const parsed = z
    .array(Case)
    .min(1)
    .superRefine((cases, ctx) => {
      const seen = new Set<string>();
      for (const [index, c] of cases.entries()) {
        if (seen.has(c.id)) {
          ctx.addIssue({ code: "custom", message: `duplicate id ${c.id}`, path: [index, "id"] });
        }
        seen.add(c.id);
      }
    })
    .safeParse(Bun.YAML.parse(text));
  if (!parsed.success) {
    throw new Error(`${source}:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

export function loadCases(path: string): CaseFile {
  return parseCases(readFileSync(path, "utf8"), path);
}

export interface Decision {
  tool: DecisionTool | "none";
  args: Record<string, unknown>;
}

export interface Verdict {
  pass: boolean;
  reasons: string[];
}

export function decisionOf(calls: Array<{ name: string; args: unknown }>): Decision {
  const call = calls.find((c) => (DECISION_TOOLS as readonly string[]).includes(c.name));
  if (!call) {
    return { tool: "none", args: {} };
  }
  const args = typeof call.args === "object" && call.args !== null ? call.args : {};
  return { tool: call.name as DecisionTool, args: { ...args } };
}

export function compare(expected: Case["expect"], actual: Decision): Verdict {
  const reasons: string[] = [];
  if (expected.tool !== actual.tool) {
    reasons.push(`expected ${expected.tool}, got ${actual.tool}`);
  } else {
    for (const [key, want] of Object.entries(expected.args)) {
      const got = actual.args[key];
      if (got !== want) {
        reasons.push(`${key}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
      }
    }
  }
  return { pass: reasons.length === 0, reasons };
}

export interface Outcome {
  id: string;
  decision: Decision;
  verdict: Verdict;
  reply: string;
  error?: string;
}

// Plays one case on a hub of its own: fake workstations that record what they are sent, and
// the state the case describes. `makeAgent` builds the agent over that hub's router and reports
// each tool call it makes to `onToolCall`.
export async function runCase(
  c: Case,
  makeAgent: (
    router: Router,
    memory: Memory,
    archive: Archive,
    onToolCall: (name: string, args: unknown) => void,
  ) => Promise<Agent>,
): Promise<Outcome> {
  let next = 0;
  const registry = new Registry({ newId: () => `s-${++next}` });
  for (const w of c.state.workstations) {
    const sessions = c.state.sessions
      .filter((s) => s.workstation === w.name)
      .map((s) => ({ sessionId: s.id, cwd: s.cwd, status: s.status }));
    registry.connectWorker(
      { name: w.name, allowedDirs: w.allowedDirs, piVersion: "1.7.0", sessions },
      () => true,
    );
    if (!w.online) {
      registry.disconnectWorker(w.name);
    }
  }
  for (const s of c.state.sessions) {
    const record = registry.sessions.get(s.id);
    if (record) {
      record.label = s.label;
      record.result = s.result;
    }
  }
  const router = new Router(registry, c.state.projects);
  const dir = mkdtempSync(join(tmpdir(), "pi-lot-eval-"));
  const memory = await Memory.open(join(dir, "memory"));
  const archive = new Archive(new Store(":memory:"));
  const calls: Array<{ name: string; args: unknown }> = [];
  const agent = await makeAgent(router, memory, archive, (name, args) =>
    calls.push({ name, args }),
  );
  const hub = new Hub({ router, agent, memory });
  let reply = "";
  let error: string | undefined;
  const conversation: Conversation = {
    id: "eval",
    channel: "eval",
    capabilities: WEB_CAPABILITIES,
    send: (output) => {
      if (output.type === "reply") {
        reply = output.text;
      } else if (output.type === "error") {
        error = output.text;
      }
    },
  };
  hub.connect(conversation);
  hub.receive(conversation, {
    channel: "eval",
    user: "owner",
    text: c.message,
    attachments: [],
  });
  await hub.idle();
  agent.dispose();
  const decision = decisionOf(calls);
  const verdict =
    error === undefined ? compare(c.expect, decision) : { pass: false, reasons: [error] };
  return { id: c.id, decision, verdict, reply, ...(error === undefined ? {} : { error }) };
}

export function formatReport(outcomes: Outcome[], model: string): string {
  const lines = [`Routing evaluation with ${model}`];
  for (const o of outcomes) {
    lines.push(`${o.verdict.pass ? "PASS" : "FAIL"}  ${o.id}`);
    if (!o.verdict.pass) {
      for (const reason of o.verdict.reasons) {
        lines.push(`      ${reason}`);
      }
      if (o.reply !== "") {
        lines.push(`      reply: ${o.reply.replaceAll("\n", " ").slice(0, 200)}`);
      }
    }
  }
  const passed = outcomes.filter((o) => o.verdict.pass).length;
  lines.push(`${passed}/${outcomes.length} passed`);
  return lines.join("\n");
}

export const EVAL_USAGE = `Usage: bun packages/hub/src/evals.ts [options]

Replays the routing cases against the hub's agent, with the real model and fake workstations.

Options:
  --model <provider/id>   Model to ask, as Pi names it (required) [PI_LOT_MODEL]
  --cases <file>          Case file [default: packages/hub/evals/routing.yaml]
  --rules-dir <dir>       Read RULES.md and RULES.accepted.md from this memory directory
                          [default: the built-in rules]
  --only <text>           Run the cases whose id contains this text
  -h, --help              Print this help

The model's credentials come from the environment, as they do for the hub.`;

export const DEFAULT_CASES = join(import.meta.dir, "..", "evals", "routing.yaml");

export async function runEvals(
  argv: string[],
  env: Record<string, string | undefined>,
): Promise<number> {
  let values: ReturnType<typeof parseArgs>["values"];
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        model: { type: "string" },
        cases: { type: "string" },
        "rules-dir": { type: "string" },
        only: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
    }));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${EVAL_USAGE}\n`);
    return 2;
  }
  if (values.help) {
    process.stdout.write(`${EVAL_USAGE}\n`);
    return 0;
  }
  const modelName = (values.model as string | undefined) ?? env.PI_LOT_MODEL;
  if (!modelName?.includes("/")) {
    process.stderr.write(`--model <provider/id> or PI_LOT_MODEL is required\n\n${EVAL_USAGE}\n`);
    return 2;
  }
  let cases: CaseFile;
  try {
    cases = loadCases((values.cases as string | undefined) ?? DEFAULT_CASES);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 2;
  }
  const only = values.only as string | undefined;
  if (only !== undefined) {
    cases = cases.filter((c) => c.id.includes(only));
  }
  let rules: string | undefined;
  const rulesDir = values["rules-dir"] as string | undefined;
  if (rulesDir !== undefined) {
    const loaded = loadRules(rulesDir);
    if (!loaded.ok) {
      process.stderr.write(`${loaded.error}\n`);
      return 2;
    }
    rules = loaded.value.rules;
  }
  const modelRuntime = await ModelRuntime.create();
  const [provider = "", ...rest] = modelName.split("/");
  const model: Model<Api> | undefined = modelRuntime.getModel(provider, rest.join("/"));
  if (!model) {
    process.stderr.write(`Unknown model ${modelName}\n`);
    return 2;
  }
  const cwd = mkdtempSync(join(tmpdir(), "pi-lot-eval-agent-"));
  const outcomes: Outcome[] = [];
  for (const c of cases) {
    outcomes.push(
      await runCase(c, async (router, memory, archive, onToolCall) =>
        createHubAgent({
          router,
          memory,
          archive,
          ...(rules === undefined ? {} : { rules }),
          cwd,
          modelRuntime,
          model,
          onToolCall,
        }),
      ),
    );
  }
  process.stdout.write(`${formatReport(outcomes, modelName)}\n`);
  return outcomes.every((o) => o.verdict.pass) ? 0 : 1;
}

if (import.meta.main) {
  process.exit(await runEvals(Bun.argv.slice(2), process.env));
}
