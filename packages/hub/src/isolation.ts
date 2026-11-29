import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Secrets the hub reads at start-up and no process it starts needs. */
export const HUB_SECRETS = ["PI_LOT_DISCORD_TOKEN", "PI_LOT_MISTRAL_API_KEY"] as const;

/**
 * `BUILTIN_TOOL_NAMES` of @anthropic-ai/claude-agent-sdk 0.3.321 (Claude Code 2.1.321), the SDK
 * pi-claude-bridge 0.13.0 ships. The SDK says the list is not complete.
 */
export const SDK_BUILTIN_TOOL_NAMES = [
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
] as const;

/**
 * Claude Code tools the SDK's list leaves out: ArtifactComments and ArtifactData write to claude.ai,
 * DesignSync and McpTaskCheck show in a Claude Code 2.1.331 session's tools, MultiEdit and Task are
 * older names Claude Code still matches.
 */
const UNLISTED_TOOL_NAMES = [
  "ArtifactComments",
  "ArtifactData",
  "DesignSync",
  "McpTaskCheck",
  "MultiEdit",
  "Task",
] as const;

/**
 * pi-claude-bridge 0.13.0 starts Claude Code with no built-in tool; these deny rules hold even under its
 * bypassPermissions mode, should a later version start it with some. A deny rule cannot spare one MCP
 * server: Claude Code applies a "*" deny to every tool, the bridge's included, whatever an allow says.
 */
export const CLAUDE_CODE_TOOLS = [...SDK_BUILTIN_TOOL_NAMES, ...UNLISTED_TOOL_NAMES];

export const CLAUDE_CODE_SETTINGS = {
  disableAllHooks: true,
  permissions: { deny: CLAUDE_CODE_TOOLS },
};

// Claude Code keeps a project's transcripts in a directory named after the project's path, with every
// character but ASCII letters and digits replaced by "-".
function claudeProjectDirName(path: string): string {
  return path.replace(/[^a-zA-Z0-9]/g, "-");
}

/**
 * Moves the hub's process into an empty directory of its own and returns it: a provider whose
 * session_start handler is never connected (pi-claude-bridge) starts its model in process.cwd().
 * With a Claude Code configuration directory, points CLAUDE_CONFIG_DIR at it, writes its settings and
 * removes the transcripts earlier starts left there.
 */
export function isolateHubProcess(
  claudeConfigDir: string | null,
  env: Record<string, string | undefined> = process.env,
): string {
  for (const name of HUB_SECRETS) {
    delete env[name];
  }
  const prefix = join(realpathSync(tmpdir()), "pi-lot-hub-");
  const cwd = mkdtempSync(prefix);
  process.chdir(cwd);
  if (claudeConfigDir === null) {
    return cwd;
  }
  const projects = join(claudeConfigDir, "projects");
  mkdirSync(projects, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(claudeConfigDir, "settings.json"),
    `${JSON.stringify(CLAUDE_CODE_SETTINGS, null, 2)}\n`,
    { mode: 0o600 },
  );
  const stale = claudeProjectDirName(prefix);
  for (const entry of readdirSync(projects)) {
    if (entry.startsWith(stale)) {
      rmSync(join(projects, entry), { recursive: true, force: true });
    }
  }
  env.CLAUDE_CONFIG_DIR = claudeConfigDir;
  return cwd;
}
