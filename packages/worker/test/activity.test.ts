import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { ACTIVITY_MAX_EVENTS, type WorkerEvent } from "@pi-lot/protocol";
import {
  type ActivityOptions,
  describeInput,
  outputPreview,
  SessionActivity,
} from "../src/activity.ts";
import { createWorktree } from "../src/worktrees.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function activity(options: Partial<ActivityOptions> = {}) {
  const sent: WorkerEvent<"session.activity">["body"][] = [];
  const session = new SessionActivity({
    sessionId: "s1",
    emit: (event) => sent.push(event.body),
    canSend: () => true,
    context: async () => null,
    flushMs: 20,
    ...options,
  });
  const observe = (event: unknown) => session.observe(event as JsonAgentSessionEvent);
  return { session, sent, observe };
}

const start = (id: string, toolName = "bash", args: unknown = { command: "ls" }) => ({
  type: "tool_execution_start",
  toolCallId: id,
  toolName,
  args,
});
const end = (id: string, toolName = "bash", text = "done", isError = false) => ({
  type: "tool_execution_end",
  toolCallId: id,
  toolName,
  result: { content: [{ type: "text", text }], details: {} },
  isError,
});

describe("SessionActivity", () => {
  test("sends a burst of events as one batch, a tool call's end in place of its start", async () => {
    const { session, sent, observe } = activity();
    observe(start("c1"));
    observe(end("c1", "bash", "a\nb"));
    observe({ type: "message_end", message: { role: "user", content: "hi" } });
    observe({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "All good." }] },
    });
    await Bun.sleep(60);
    await session.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.events).toEqual([
      expect.objectContaining({ kind: "tool", id: "c1", status: "ok", output: "a\nb" }),
      expect.objectContaining({ kind: "text", text: "All good." }),
    ]);
  });

  test("a tool call that ends after its start was sent keeps the start's time and input", async () => {
    const { session, sent, observe } = activity();
    observe(start("c1", "bash", { command: "bun test" }));
    await session.flush();
    observe(end("c1", "bash", "boom", true));
    await session.flush();
    expect(sent.map((body) => body.events[0])).toEqual([
      expect.objectContaining({ status: "running", input: "bun test" }),
      expect.objectContaining({ status: "error", input: "bun test", at: sent[0]?.events[0]?.at }),
    ]);
  });

  test("holds batches while the hub cannot take them, keeping the newest and counting the rest", async () => {
    let open = false;
    const { session, sent, observe } = activity({ canSend: () => open });
    for (let i = 0; i < ACTIVITY_MAX_EVENTS + 5; i++) {
      observe(start(`c${i}`));
    }
    await session.flush();
    expect(sent).toEqual([]);
    open = true;
    await session.flush();
    session.stop();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.dropped).toBe(5);
    expect(sent[0]?.events).toHaveLength(ACTIVITY_MAX_EVENTS);
    expect(sent[0]?.events[0]).toMatchObject({ id: "c5" });
  });

  test("sends the turn's start and end", async () => {
    const { session, sent, observe } = activity();
    observe({ type: "agent_start" });
    await session.flush();
    observe({ type: "agent_settled", aborted: false });
    await session.flush();
    expect(sent[0]?.turn).toEqual({ startedAt: expect.any(String), endedAt: null });
    expect(sent[1]?.turn?.startedAt).toBe(sent[0]?.turn?.startedAt);
    expect(sent[1]?.turn?.endedAt).toBeString();
  });
});

describe("what a tool call shows", () => {
  test("the input is the command, pattern or path, on one line", () => {
    expect(describeInput({ command: "bun test\n  --watch" })).toBe("bun test --watch");
    expect(describeInput({ pattern: "createSession", path: "packages/" })).toBe(
      "createSession packages/",
    );
    expect(describeInput({ other: 1 })).toBe('{"other":1}');
    expect(describeInput({ command: "x".repeat(500) })).toHaveLength(200);
  });

  test("the output is the result's text, cut to its first lines", () => {
    const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    expect(outputPreview({ content: [{ type: "text", text: long }] }).split("\n")).toHaveLength(12);
    expect(outputPreview({ content: [{ type: "image", data: "…" }] })).toBe("");
    expect(outputPreview("plain")).toBe("plain");
  });
});

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

function gitRepo(): { repo: string; run: (...args: string[]) => void } {
  const repo = mkdtempSync(join(tmpdir(), "pi-lot-changes-"));
  dirs.push(repo);
  const run = (...args: string[]) => {
    Bun.spawnSync(["git", ...args], { cwd: repo, env: GIT_ENV });
  };
  run("init", "-q", "-b", "main");
  run("commit", "-q", "--allow-empty", "-m", "init");
  return { repo, run };
}

describe("createWorktree", () => {
  test("runs no hook, fsmonitor or filter the repository's config names", async () => {
    const { repo, run } = gitRepo();
    const marks = mkdtempSync(join(tmpdir(), "pi-lot-marks-"));
    dirs.push(marks);
    const mark = (name: string) => `sh -c 'touch ${marks}/${name}; cat'`;
    writeFileSync(join(repo, ".gitattributes"), "*.txt filter=evil\n*.md filter=proc\n");
    writeFileSync(join(repo, "a.txt"), "one\n");
    writeFileSync(join(repo, "b.md"), "one\n");
    run("add", ".");
    run("commit", "-q", "-m", "files");
    run("config", "filter.evil.clean", mark("clean"));
    run("config", "filter.evil.smudge", mark("smudge"));
    run("config", "filter.evil.required", "true");
    run("config", "filter.proc.process", mark("process"));
    run("config", "core.fsmonitor", mark("fsmonitor"));
    for (const hook of ["post-checkout", "reference-transaction"]) {
      const file = join(repo, ".git", "hooks", hook);
      mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
      writeFileSync(file, `#!/bin/sh\ntouch ${marks}/${hook}\n`);
      chmodSync(file, 0o755);
    }

    const worktree = await createWorktree({
      cwd: repo,
      root: join(repo, ".worktrees"),
      sessionId: "s1",
    });
    expect(worktree).not.toBeNull();
    const path = worktree?.path ?? "";
    expect(existsSync(join(path, "a.txt"))).toBe(true);
    expect(existsSync(join(path, "b.md"))).toBe(true);
    expect(readdirSync(marks)).toEqual([]);
  });
});
