import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_CODE_SETTINGS,
  CLAUDE_CODE_TOOLS,
  isolateHubProcess,
  SDK_BUILTIN_TOOL_NAMES,
} from "../src/isolation.ts";

const startDir = process.cwd();
afterEach(() => process.chdir(startDir));

const staleProject = (prefix: string) =>
  `${join(realpathSync(tmpdir()), prefix).replace(/[^a-zA-Z0-9]/g, "-")}old`;

test("moves the process into an empty directory of its own and drops the hub's secrets", () => {
  const env: Record<string, string | undefined> = {
    PI_LOT_DISCORD_TOKEN: "fake-token",
    PI_LOT_MISTRAL_API_KEY: "fake-key",
    PI_LOT_MODEL: "anthropic/claude-sonnet-5-5",
  };
  const cwd = isolateHubProcess(null, env);
  expect(process.cwd()).toBe(cwd);
  expect(readdirSync(cwd)).toEqual([]);
  expect(env).toEqual({ PI_LOT_MODEL: "anthropic/claude-sonnet-5-5" });
});

test("gives Claude Code its configuration directory, its settings and no earlier hub transcript", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "pi-lot-isolation-test-")), "claude-code");
  mkdirSync(join(dir, "projects", staleProject("pi-lot-hub-")), { recursive: true });
  mkdirSync(join(dir, "projects", "-home-owner-repo"), { recursive: true });
  const env: Record<string, string | undefined> = { CLAUDE_CONFIG_DIR: "/home/owner/.claude" };
  isolateHubProcess(dir, env);
  expect(env.CLAUDE_CONFIG_DIR).toBe(dir);
  expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))).toEqual(
    JSON.parse(JSON.stringify(CLAUDE_CODE_SETTINGS)),
  );
  expect(CLAUDE_CODE_SETTINGS.disableAllHooks).toBe(true);
  expect(CLAUDE_CODE_SETTINGS.permissions.deny).toContain("Bash");
  expect(readdirSync(join(dir, "projects"))).toEqual(["-home-owner-repo"]);
});

// BUILTIN_TOOL_NAMES as @anthropic-ai/claude-agent-sdk 0.3.321 (Claude Code 2.1.321) exports it, copied from its sdk.d.ts.
const SDK_0_3_321_BUILTIN_TOOL_NAMES = [
  "Agent",
  "Artifact",
  "AskUserQuestion",
  "Bash",
  "ClaudeDesign",
  "CronCreate",
  "CronDelete",
  "CronList",
  "Edit",
  "EndConversation",
  "EnterPlanMode",
  "EnterWorktree",
  "ExitPlanMode",
  "ExitWorktree",
  "Glob",
  "Grep",
  "ListAgents",
  "ListMcpResourcesTool",
  "LSP",
  "Monitor",
  "NotebookEdit",
  "OfferChromeSetup",
  "PowerShell",
  "Projects",
  "propose_skills",
  "ProposeGoal",
  "PushNotification",
  "Read",
  "ReadMcpResourceDirTool",
  "ReadMcpResourceTool",
  "ReadNotifications",
  "RemoteTrigger",
  "ReportFindings",
  "ScheduleWakeup",
  "SendFeedback",
  "SendMessage",
  "SendUserFile",
  "SendUserMessage",
  "ShareOnboardingGuide",
  "ShowOnboardingRolePicker",
  "Skill",
  "SubagentHandback",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskStop",
  "TaskUpdate",
  "TodoWrite",
  "ToolSearch",
  "WaitForMcpServers",
  "WebFetch",
  "WebSearch",
  "Workflow",
  "Write",
];

test("denies every built-in tool the Claude Agent SDK 0.3.321 lists, and the claude.ai ones it leaves out", () => {
  const sdkNames: readonly string[] = SDK_BUILTIN_TOOL_NAMES;
  const denied: readonly string[] = CLAUDE_CODE_TOOLS;
  expect([...sdkNames]).toEqual(SDK_0_3_321_BUILTIN_TOOL_NAMES);
  for (const name of [...SDK_0_3_321_BUILTIN_TOOL_NAMES, "ArtifactComments", "ArtifactData"]) {
    expect(denied).toContain(name);
  }
  expect(CLAUDE_CODE_SETTINGS.permissions.deny).toEqual(CLAUDE_CODE_TOOLS);
});
