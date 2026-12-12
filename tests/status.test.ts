import { setTimeout as sleep } from "node:timers/promises";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import {
  describeStep,
  formatDuration,
  interruptedStatus,
  redactSecrets,
  StatusMessage,
  type StatusOptions,
} from "../src/status.ts";
import { fakeChat } from "./fakes.ts";

const ROOM = "!room:localhost";

function setup(options: Partial<StatusOptions> = {}) {
  const chat = fakeChat();
  chat.sendText.mockResolvedValue("$status");
  const writes: [string, string][] = [];
  const status = new StatusMessage(
    ROOM,
    chat,
    { delayMs: 20, updateIntervalMs: 10, maxVisibleSteps: 10, ...options },
    pino({ level: "silent" }),
    (eventId, body) => writes.push([eventId, body]),
  );
  return { chat, status, writes };
}

function start(status: StatusMessage, id: string, command: string): void {
  status.onProgress({
    type: "tool_start",
    id,
    tool: "bash",
    args: { command },
  });
}

describe("StatusMessage", () => {
  it("ends an interrupted run with its running steps failed, and reports each write", async () => {
    const { chat, status, writes } = setup();
    start(status, "1", "npm test");
    await sleep(40);
    await status.finish("interrupted");
    const [, , body] = chat.editText.mock.calls.at(-1) ?? [];
    expect(body).toMatch(/^⏹ Interrupted · 1 step · /);
    expect(body).toContain("✗ bash `npm test`");
    expect(writes.at(-1)).toEqual(["$status", body]);
  });

  it("stays silent when the run has used no tool", async () => {
    const { chat, status } = setup();
    await sleep(40);
    await status.finish("done");
    expect(chat.sendText).not.toHaveBeenCalled();
  });

  it("replays the steps taken before the delay when it appears", async () => {
    const { chat, status } = setup();
    start(status, "1", "ls");
    start(status, "2", "npm test");
    await sleep(40);
    expect(chat.sendText).toHaveBeenCalledTimes(1);
    const [, body] = chat.sendText.mock.calls[0];
    expect(body).toContain("▸ bash `ls`");
    expect(body).toContain("▸ bash `npm test`");
    await status.finish("done");
  });

  it("appears on the first tool used after the delay", async () => {
    const { chat, status } = setup();
    await sleep(40);
    expect(chat.sendText).not.toHaveBeenCalled();
    start(status, "1", "ls");
    await status.finish("done");
    expect(chat.sendText).toHaveBeenCalledTimes(1);
  });

  it("batches rapid steps into few edits", async () => {
    const { chat, status } = setup({ updateIntervalMs: 30 });
    start(status, "0", "ls");
    await sleep(30);
    for (let i = 1; i <= 20; i++) {
      start(status, String(i), `cat file${i}`);
    }
    await sleep(50);
    expect(chat.editText.mock.calls.length).toBeLessThanOrEqual(2);
    await status.finish("done");
  });

  it("shows the last steps and counts the hidden ones", async () => {
    const { chat, status } = setup({ maxVisibleSteps: 3 });
    for (let i = 1; i <= 5; i++) {
      start(status, String(i), `step${i}`);
      status.onProgress({ type: "tool_end", id: String(i), isError: false });
    }
    await sleep(30);
    await status.finish("done");
    const body = chat.editText.mock.lastCall?.[2] ?? "";
    expect(body).toMatch(/^✅ Done · 5 steps · \d+ s/);
    expect(body).toContain("… and 2 earlier steps");
    expect(body).not.toContain("step2");
    expect(body).toContain("✓ bash `step5`");
  });

  it("marks the unfinished step as failed when the run fails", async () => {
    const { chat, status } = setup();
    start(status, "1", "npm test");
    await sleep(30);
    await status.finish("failed");
    const body = chat.editText.mock.lastCall?.[2] ?? "";
    expect(body).toMatch(/^❌ Failed · 1 step/);
    expect(body).toContain("✗ bash `npm test`");
  });

  it("edits the message it posted", async () => {
    const { chat, status } = setup();
    start(status, "1", "ls");
    await sleep(30);
    await status.finish("done");
    expect(chat.editText.mock.lastCall?.[1]).toBe("$status");
  });
});

describe("describeStep", () => {
  it("shows the command or path the tool works on", () => {
    expect(describeStep("bash", { command: "npm\n  test" })).toBe(
      "bash `npm test`",
    );
    expect(describeStep("read", { path: "src/a.ts" })).toBe("read `src/a.ts`");
    expect(describeStep("todo", {})).toBe("todo");
  });

  it("truncates long details and neutralises backticks", () => {
    const step = describeStep("bash", {
      command: `echo \`x\` ${"y".repeat(100)}`,
    });
    expect(step).toContain("echo 'x'");
    expect(step.endsWith("…`")).toBe(true);
  });
});

describe("redactSecrets", () => {
  it.each([
    [
      `curl -H "Authorization: Bearer abc.def" https://api`,
      `curl -H "Authorization: ***" https://api`,
    ],
    [
      "curl -H 'x-api-key: k123' https://api",
      "curl -H 'x-api-key: ***' https://api",
    ],
    ["http GET api Bearer:x Bearer abc", "http GET api Bearer:x Bearer ***"],
    ["psql --password hunter2 -h db", "psql --password *** -h db"],
    ["gh auth --with-token=ghp_x", "gh auth --with-token=***"],
    ["GITHUB_TOKEN=ghp_x npm publish", "GITHUB_TOKEN=*** npm publish"],
    ["export DB_PASSWORD=s3cret; run", "export DB_PASSWORD=***; run"],
    [
      "git clone https://bob:pw@git.example/r",
      "git clone https://bob:***@git.example/r",
    ],
  ])("masks %s", (command, expected) => {
    expect(redactSecrets(command)).toBe(expected);
  });

  it("leaves ordinary commands alone", () => {
    for (const command of [
      "npm test -- tokens.test.ts",
      "grep -rn password src/",
      "git push origin main",
      "ls -la https://example.com/a",
    ]) {
      expect(redactSecrets(command)).toBe(command);
    }
  });

  it("masks the command a status step shows", () => {
    expect(describeStep("bash", { command: "API_KEY=k1 ./deploy" })).toBe(
      "bash `API_KEY=*** ./deploy`",
    );
  });
});

describe("formatDuration", () => {
  it("uses seconds under a minute and minutes past it", () => {
    expect(formatDuration(42_400)).toBe("42 s");
    expect(formatDuration(134_000)).toBe("2 min 14 s");
  });
});

describe("interruptedStatus", () => {
  it("marks the run and its running steps as interrupted", () => {
    expect(
      interruptedStatus(
        ["⏳ Working · 2 steps · 5 s", "✓ read `a`", "▸ bash `b`"].join("\n"),
      ),
    ).toBe(
      ["⏹ Interrupted · 2 steps · 5 s", "✓ read `a`", "✗ bash `b`"].join("\n"),
    );
  });
});
