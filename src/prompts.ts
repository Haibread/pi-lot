import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const CREATE_CHANNEL_TOOL = "create_channel";
export const ASK_USER_TOOL = "ask_user";

export const AGENT_RULES_FILE = new URL("../agent/AGENTS.md", import.meta.url);
export const ROOM_RULES_FILE = "AGENTS.md";

export async function loadAgentRules(): Promise<string> {
  return readFile(AGENT_RULES_FILE, "utf8");
}

export async function loadRoomRules(
  roomDir: string,
): Promise<string | undefined> {
  try {
    const rules = await readFile(join(roomDir, ROOM_RULES_FILE), "utf8");
    return rules.trim() || undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

// The rules say how to behave in each kind of room; these lines say which kind
// of room this one is, then add the room's own rules.
export function roomInstructions(
  rules: string,
  options: { lobby: boolean; topic?: string },
  roomRules?: string,
): string[] {
  const facts = [
    options.lobby
      ? "This room is the lobby."
      : "This room is a dedicated channel, not the lobby.",
  ];
  if (options.topic) {
    facts.push(`This room's topic is: "${options.topic}".`);
  }
  const instructions = [rules, `# This room\n\n${facts.join("\n")}`];
  if (roomRules) {
    instructions.push(`# This room's rules\n\n${roomRules}`);
  }
  return instructions;
}
