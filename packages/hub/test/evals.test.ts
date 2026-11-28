import { describe, expect, test } from "bun:test";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type Case,
  compare,
  DECISION_TOOLS,
  DEFAULT_CASES,
  decisionOf,
  formatReport,
  loadCases,
  parseCases,
  runCase,
} from "../src/evals.ts";
import { scriptedAgent } from "./support.ts";

describe("the case file", () => {
  test("loads, with unique ids and a dozen realistic cases", () => {
    const cases = loadCases(DEFAULT_CASES);
    expect(cases.length).toBeGreaterThanOrEqual(10);
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    for (const c of cases) {
      const known = new Set(c.state.sessions.map((s) => s.workstation));
      const declared = new Set(c.state.workstations.map((w) => w.name));
      expect([...known].every((name) => declared.has(name))).toBe(true);
    }
  });

  test("covers every routing tool and the cases where the hub must not route", () => {
    const tools = new Set(loadCases(DEFAULT_CASES).map((c) => c.expect.tool));
    for (const tool of [...DECISION_TOOLS, "none"]) {
      expect(tools.has(tool as never)).toBe(true);
    }
  });

  test("rejects a duplicate id and an unknown field", () => {
    const one = "- id: a\n  message: hi\n  expect: { tool: none }\n";
    expect(() => parseCases(`${one}${one}`)).toThrow(/duplicate id a/);
    expect(() =>
      parseCases("- id: a\n  message: hi\n  expect: { tool: none, extra: 1 }\n"),
    ).toThrow();
    expect(() => parseCases("- id: a\n  message: hi\n  expect: { tool: fly }\n")).toThrow();
  });
});

describe("compare", () => {
  const expected: Case["expect"] = {
    tool: "create_session",
    args: { project: "api", read_only: true },
  };

  test("passes when the tool and every named argument match, whatever else is passed", () => {
    const actual = decisionOf([
      { name: "read_note", args: {} },
      { name: "create_session", args: { project: "api", read_only: true, prompt: "go" } },
    ]);
    expect(compare(expected, actual)).toEqual({ pass: true, reasons: [] });
  });

  test("names what differs", () => {
    const wrongArgs = decisionOf([{ name: "create_session", args: { project: "web" } }]);
    expect(compare(expected, wrongArgs).reasons).toEqual([
      'project: expected "api", got "web"',
      "read_only: expected true, got undefined",
    ]);
    expect(compare(expected, decisionOf([])).reasons).toEqual([
      "expected create_session, got none",
    ]);
  });

  test("no routing tool called is the decision none", () => {
    const decision = decisionOf([{ name: "search_archive", args: { query: "x" } }]);
    expect(decision.tool).toBe("none");
    expect(compare({ tool: "none", args: {} }, decision).pass).toBe(true);
  });
});

describe("runCase", () => {
  const [project] = parseCases(`
- id: api
  message: fix the login test in the api
  state:
    workstations: [{ name: dev-1 }]
    projects: [{ name: api, path: /srv/repos/api, workstations: [dev-1] }]
  expect: { tool: create_session, args: { project: api } }
`);
  if (!project) {
    throw new Error("no case");
  }

  const play = (c: Case, steps: FauxResponseStep[]) =>
    runCase(c, async (router, _memory, _archive, onToolCall) => {
      const scripted = await scriptedAgent(
        router.registry,
        router,
        undefined,
        undefined,
        onToolCall,
      );
      scripted.script(steps);
      return scripted.agent;
    });

  test("records the tool call the scripted LLM makes and passes a matching case", async () => {
    const outcome = await play(project, [
      fauxAssistantMessage(fauxToolCall("create_session", { project: "api", prompt: "fix it" })),
      fauxAssistantMessage("Started."),
    ]);
    expect(outcome.verdict).toEqual({ pass: true, reasons: [] });
    expect(outcome.reply).toBe("Started.");
  });

  test("fails a case whose decision differs, and reports it", async () => {
    const outcome = await play(project, [fauxAssistantMessage("Which project do you mean?")]);
    expect(outcome.verdict.pass).toBe(false);
    const report = formatReport([outcome], "faux/model");
    expect(report).toContain("FAIL  api");
    expect(report).toContain("expected create_session, got none");
    expect(report).toContain("reply: Which project do you mean?");
    expect(report).toContain("0/1 passed");
  });

  test("plays the state the case describes: an offline workstation, a session, a designation", async () => {
    const [c] = parseCases(`
- id: designated
  message: "@dev-2 run the benchmarks"
  state:
    workstations: [{ name: dev-1 }, { name: dev-2, online: false }]
    sessions: [{ id: s-1, workstation: dev-1, cwd: /srv/repos/a, label: tests }]
  expect: { tool: none }
`);
    let prompt = "";
    const outcome = await runCase(c as Case, async (router, _m, _a, onToolCall) => {
      const scripted = await scriptedAgent(
        router.registry,
        router,
        undefined,
        undefined,
        onToolCall,
      );
      scripted.script([fauxAssistantMessage("Dev-2 is offline.")]);
      scripted.prompts.push = (...items: string[]) => {
        prompt = items.join("");
        return 0;
      };
      return scripted.agent;
    });
    expect(outcome.verdict.pass).toBe(true);
    expect(prompt).toContain("dev-2 (offline");
    expect(prompt).toContain("dev-1 (online");
    expect(prompt).toContain("s-1");
    expect(prompt).toContain("designated workstation dev-2");
  });
});
