import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BotState } from "../src/state.ts";

const ROOM = "!room:localhost";
const log = pino({ level: "silent" });

describe("BotState", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "bot-state-"));
    file = join(dir, "state", "bot.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("starts empty without a file", async () => {
    const state = await BotState.load(file, log);
    expect(state.syncToken).toBeUndefined();
    expect(state.pending()).toEqual([]);
    expect(state.runs()).toEqual([]);
  });

  it("reads back what it wrote", async () => {
    const state = await BotState.load(file, log);
    state.setSyncToken("s42");
    state.addPending(ROOM, "$a");
    state.addPending(ROOM, "$b");
    state.complete(ROOM, ["$a"]);
    state.startRun(ROOM);
    state.updateRun(ROOM, { statusEventId: "$status", statusBody: "⏳" });
    state.setBrief("!channel:localhost", { text: "Do it", sender: "@a:x" });
    await state.flush();

    const loaded = await BotState.load(file, log);
    expect(loaded.syncToken).toBe("s42");
    expect(loaded.pending()).toEqual([[ROOM, ["$b"]]]);
    expect(loaded.isKnown(ROOM, "$a")).toBe(true);
    expect(loaded.isKnown(ROOM, "$c")).toBe(false);
    expect(loaded.runs()).toEqual([
      [ROOM, { statusEventId: "$status", statusBody: "⏳" }],
    ]);
    expect(loaded.briefs()).toEqual(["!channel:localhost"]);
    expect(loaded.brief("!channel:localhost")).toEqual({
      text: "Do it",
      sender: "@a:x",
    });
  });

  it("writes again once the cause of a failed write is gone", async () => {
    const state = await BotState.load(file, log);
    await mkdir(file, { recursive: true });
    state.setSyncToken("s1");
    await expect(state.flush()).rejects.toThrow();

    await rm(file, { recursive: true });
    await state.flush();
    expect((await BotState.load(file, log)).syncToken).toBe("s1");
  });

  it("starts afresh from a file it cannot read", async () => {
    const corrupt = join(dir, "bot.json");
    await writeFile(corrupt, "{not json");
    const state = await BotState.load(corrupt, log);
    expect(state.syncToken).toBeUndefined();
  });

  it("drops malformed fields and keeps the rest", async () => {
    const partial = join(dir, "bot.json");
    await writeFile(
      partial,
      JSON.stringify({
        syncToken: 7,
        rooms: { [ROOM]: { pending: ["$a", 3], done: ["$b"] } },
      }),
    );
    const state = await BotState.load(partial, log);
    expect(state.syncToken).toBeUndefined();
    expect(state.pending()).toEqual([]);
    expect(state.isKnown(ROOM, "$b")).toBe(true);
  });

  it("remembers a bounded number of done events", () => {
    const state = BotState.inMemory();
    state.complete(
      ROOM,
      Array.from({ length: 150 }, (_, index) => `$${index}`),
    );
    expect(state.isKnown(ROOM, "$0")).toBe(false);
    expect(state.isKnown(ROOM, "$149")).toBe(true);
  });
});
