import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { roomDirectory } from "../src/agent.ts";
import {
  CREATE_CHANNEL_TOOL,
  loadAgentRules,
  loadRoomRules,
  roomInstructions,
} from "../src/prompts.ts";

describe("loadAgentRules", () => {
  it("reads the rules, which describe the channel tool", async () => {
    expect(await loadAgentRules()).toContain(CREATE_CHANNEL_TOOL);
  });
});

describe("roomInstructions", () => {
  it("puts the rules first, then says which room this is", () => {
    const [rules, room] = roomInstructions("RULES", { lobby: true });
    expect(rules).toBe("RULES");
    expect(room).toContain("This room is the lobby.");
  });

  it("adds the room's own rules last", () => {
    const instructions = roomInstructions(
      "RULES",
      { lobby: false },
      "Use pnpm",
    );
    expect(instructions).toHaveLength(3);
    expect(instructions[2]).toBe("# This room's rules\n\nUse pnpm");
  });

  it("names the room's topic", () => {
    const [, room] = roomInstructions("RULES", {
      lobby: false,
      topic: "Answer in French",
    });
    expect(room).toContain("not the lobby");
    expect(room).toContain('"Answer in French"');
  });
});

describe("loadRoomRules", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "room-rules-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("reads the AGENTS.md of the room's directory only", async () => {
    const room = join(root, "room");
    await mkdir(room);
    await writeFile(join(root, "AGENTS.md"), "parent rules");
    expect(await loadRoomRules(room)).toBeUndefined();
    await writeFile(join(room, "AGENTS.md"), "room rules\n");
    expect(await loadRoomRules(room)).toBe("room rules");
  });
});

describe("roomDirectory", () => {
  it("makes a safe directory name from a room ID", () => {
    expect(roomDirectory("!aB3_x-Y:localhost")).toBe("aB3_x-Y_localhost");
    expect(roomDirectory("!a/b+c")).toBe("a_b_c");
  });
});
