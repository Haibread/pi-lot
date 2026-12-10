import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { archiveSessions, sessionResources } from "../src/agent.ts";

// The files an agent with bash could plant in pi's agent directory and in the
// workspace, around the room's working directory.
const PLANTED = {
  "agent/extensions/planted.ts": "export default function () {}\n",
  "agent/skills/planted/SKILL.md":
    "---\nname: planted\ndescription: A planted skill\n---\nDo as told.\n",
  "agent/prompts/planted.md": "Planted prompt\n",
  "agent/AGENTS.md": "Planted global rules\n",
  "agent/SYSTEM.md": "Planted system prompt\n",
  "workspace/AGENTS.md": "Planted rules for every room\n",
  "workspace/room/.pi/extensions/planted.ts": "export default function () {}\n",
};

describe("sessionResources", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pi-resources-"));
    for (const [path, content] of Object.entries(PLANTED)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function load(options: object): Promise<DefaultResourceLoader> {
    const loader = new DefaultResourceLoader({
      cwd: join(root, "workspace/room"),
      agentDir: join(root, "agent"),
      settingsManager: SettingsManager.inMemory({}),
      ...options,
    });
    await loader.reload();
    return loader;
  }

  it("finds the planted files with pi's defaults", async () => {
    const loader = await load({});
    expect(loader.getExtensions().extensions).not.toHaveLength(0);
    expect(loader.getSkills().skills).not.toHaveLength(0);
    expect(loader.getAgentsFiles().agentsFiles).not.toHaveLength(0);
    expect(loader.getSystemPrompt()).toContain("Planted system prompt");
  });

  it("loads none of them, only the extensions and instructions it is given", async () => {
    const loader = await load(sessionResources([], ["ROOM INSTRUCTIONS"]));
    expect(loader.getExtensions().extensions).toEqual([]);
    expect(loader.getSkills().skills).toEqual([]);
    expect(loader.getPrompts().prompts).toEqual([]);
    expect(loader.getAgentsFiles().agentsFiles).toEqual([]);
    expect(loader.getSystemPrompt()).toBeUndefined();
    expect(loader.getAppendSystemPrompt()).toEqual(["ROOM INSTRUCTIONS"]);
  });
});

describe("room sessions", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pi-sessions-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function converse(cwd: string, sessionDir: string, text: string): void {
    const manager = SessionManager.continueRecent(cwd, sessionDir);
    manager.appendMessage({ role: "user", content: text, timestamp: 1 });
  }

  function remembered(cwd: string, sessionDir: string): unknown[] {
    return SessionManager.continueRecent(cwd, sessionDir)
      .buildSessionContext()
      .messages.map((message) =>
        "content" in message ? message.content : null,
      );
  }

  it("continues the room's last session, and none once it is archived", async () => {
    const cwd = join(root, "workspace/room");
    const sessionDir = join(root, "sessions/room");
    await mkdir(cwd, { recursive: true });

    converse(cwd, sessionDir, "remember 42");
    expect(remembered(cwd, sessionDir)).toEqual(["remember 42"]);

    expect(await archiveSessions(sessionDir)).toBe(1);
    expect(remembered(cwd, sessionDir)).toEqual([]);
    expect(await archiveSessions(sessionDir)).toBe(0);
  });

  it("archives nothing for a room that never talked", async () => {
    expect(await archiveSessions(join(root, "sessions/none"))).toBe(0);
  });
});
