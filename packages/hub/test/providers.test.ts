import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createHubAgent, HUB_TOOL_NAMES, SYSTEM_PROMPT } from "../src/agent.ts";
import { CHECKED_BRIDGE, isUncheckedBridge, loadProviderExtensions } from "../src/providers.ts";
import { Registry } from "../src/registry.ts";

const fixture = (name: string) => join(import.meta.dir, "extensions", `${name}.ts`);

async function load(paths: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "pi-lot-providers-test-"));
  const modelRuntime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: join(dir, "models.json"),
  });
  return { dir, modelRuntime, result: await loadProviderExtensions(paths, modelRuntime, dir) };
}

describe("loadProviderExtensions", () => {
  test("an extension that registers a provider gives the hub its model, and nothing else", async () => {
    const { dir, modelRuntime, result } = await load([fixture("provider")]);
    expect(result).toMatchObject({
      ok: true,
      value: [
        {
          path: fixture("provider"),
          providers: ["fixture"],
          ignoredEvents: ["before_agent_start"],
        },
      ],
    });
    const model = modelRuntime.getModel("fixture", "echo");
    expect(model).toBeDefined();
    if (!model) {
      return;
    }
    const agent = await createHubAgent({ registry: new Registry(), cwd: dir, modelRuntime, model });
    expect(await agent.ask("ping")).toBe("pong");
    expect(agent.activeTools()).toEqual([...HUB_TOOL_NAMES]);
    expect(agent.systemPrompt()).toStartWith(SYSTEM_PROMPT);
    expect(agent.systemPrompt()).not.toContain("Injected");
    agent.dispose();
  });

  test("refuses an extension that registers a tool", async () => {
    const { modelRuntime, result } = await load([fixture("tool")]);
    expect(result).toEqual({
      ok: false,
      error: `${fixture("tool")} registers tool read_file: the hub takes providers only`,
    });
    expect(modelRuntime.getProvider("fixture-tool")).toBeUndefined();
  });

  test.each([
    ["command", "command deploy"],
    ["flag", "flag yolo"],
    ["shortcut", "shortcut ctrl+shift+y"],
    ["renderer", "message renderer note"],
    ["mcp", "MCP server docs"],
  ])("refuses an extension that registers a %s", async (name, registered) => {
    const { modelRuntime, result } = await load([fixture(name)]);
    expect(result).toEqual({
      ok: false,
      error: `${fixture(name)} registers ${registered}: the hub takes providers only`,
    });
    expect(modelRuntime.getProvider(`fixture-${name}`)).toBeUndefined();
  });

  test("takes a provider registered by name and configuration", async () => {
    const { dir, modelRuntime, result } = await load([fixture("legacy")]);
    expect(result).toMatchObject({ ok: true, value: [{ providers: ["legacy"] }] });
    const model = modelRuntime.getModel("legacy", "echo");
    expect(model).toBeDefined();
    if (!model) {
      return;
    }
    const agent = await createHubAgent({ registry: new Registry(), cwd: dir, modelRuntime, model });
    expect(await agent.ask("ping")).toBe("pong");
    agent.dispose();
  });

  test("registers nothing from any extension when one of them is refused", async () => {
    const { modelRuntime, result } = await load([fixture("provider"), fixture("tool")]);
    expect(result.ok).toBe(false);
    expect(modelRuntime.getProvider("fixture")).toBeUndefined();
    expect(modelRuntime.getProvider("fixture-tool")).toBeUndefined();
  });

  test("reads the package an extension comes from, and tells a pi-claude-bridge of another version", async () => {
    const path = join(import.meta.dir, "extensions", "other-bridge");
    const { result } = await load([path]);
    expect(result).toMatchObject({
      ok: true,
      value: [{ package: { name: "pi-claude-bridge", version: "0.12.0" } }],
    });
    if (!result.ok) {
      return;
    }
    const [extension] = result.value;
    expect(extension && isUncheckedBridge(extension)).toBe(true);
    expect(extension && isUncheckedBridge({ ...extension, package: CHECKED_BRIDGE })).toBe(false);
  });

  test("refuses an extension that registers no provider", async () => {
    const { result } = await load([fixture("none")]);
    expect(result).toEqual({ ok: false, error: `${fixture("none")} registers no provider` });
  });

  test("refuses a path that does not load", async () => {
    const { result } = await load([fixture("missing")]);
    expect(result.ok).toBe(false);
  });

  test("loads nothing when given no path", async () => {
    const { result } = await load([]);
    expect(result).toEqual({ ok: true, value: [] });
  });
});
