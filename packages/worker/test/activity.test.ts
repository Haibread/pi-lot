import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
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
import { READ_ONLY_TOOLS } from "../src/sessions.ts";
import { changedFiles, createWorktree, git, regularFileBytes } from "../src/worktrees.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function activity(options: Partial<ActivityOptions> = {}) {
  const sent: WorkerEvent<"session.activity">["body"][] = [];
  const changes = { calls: 0 };
  const session = new SessionActivity({
    sessionId: "s1",
    readOnlyTools: READ_ONLY_TOOLS,
    emit: (event) => sent.push(event.body),
    canSend: () => true,
    changes: async () => {
      changes.calls += 1;
      return { files: [], total: 0 };
    },
    context: async () => null,
    flushMs: 20,
    ...options,
  });
  const observe = (event: unknown) => session.observe(event as JsonAgentSessionEvent);
  return { session, sent, changes, observe };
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

  test("counts changes after a writing tool and when the turn settles, not after a read", async () => {
    const { session, changes, observe } = activity();
    observe(start("c1", "read", { path: "a.ts" }));
    observe(end("c1", "read"));
    await session.flush();
    expect(changes.calls).toBe(0);
    observe(start("c2", "edit", { path: "a.ts" }));
    observe(end("c2", "edit"));
    await session.flush();
    expect(changes.calls).toBe(1);
    observe({ type: "agent_settled", aborted: false });
    await session.flush();
    expect(changes.calls).toBe(2);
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

describe("changedFiles", () => {
  test("never reads through a link, nor a file past the size it counts", async () => {
    const { repo } = gitRepo();
    const outside = mkdtempSync(join(tmpdir(), "pi-lot-outside-"));
    dirs.push(outside);
    writeFileSync(join(outside, "big"), "x\n".repeat(1 << 20));
    symlinkSync("/dev/zero", join(repo, "zero"));
    symlinkSync(join(outside, "big"), join(repo, "big-link"));
    writeFileSync(join(repo, "big-here"), "x\n".repeat(1 << 20));
    const changes = await changedFiles(repo, "HEAD");
    expect(changes?.files).toEqual([
      { path: "big-here", added: null, removed: null },
      { path: "big-link", added: null, removed: null },
      { path: "zero", added: null, removed: null },
    ]);
  });

  test("reads a regular file only, so a file swapped for a FIFO or a device is not read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-lot-special-"));
    dirs.push(dir);
    Bun.spawnSync(["mkfifo", join(dir, "fifo")]);
    symlinkSync(join(dir, "plain"), join(dir, "link"));
    writeFileSync(join(dir, "plain"), "a\n");
    expect(await regularFileBytes(join(dir, "fifo"))).toBeNull();
    expect(await regularFileBytes("/dev/zero")).toBeNull();
    expect(await regularFileBytes(join(dir, "link"))).toBeNull();
    expect(await regularFileBytes(join(dir, "plain"))).toEqual(new TextEncoder().encode("a\n"));
  });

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
    writeFileSync(join(path, "a.txt"), "one\ntwo\n");
    expect(await changedFiles(path, worktree?.commit ?? "")).toEqual({
      files: [{ path: "a.txt", added: 1, removed: 0 }],
      total: 1,
    });
    expect(existsSync(join(path, "b.md"))).toBe(true);
    expect(readdirSync(marks)).toEqual([]);
  });

  test("counts committed, modified, untracked and binary files since the base", async () => {
    const repo = mkdtempSync(join(tmpdir(), "pi-lot-changes-"));
    dirs.push(repo);
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    };
    const run = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, env });
    run("init", "-q", "-b", "main");
    writeFileSync(join(repo, "kept.txt"), "a\nb\nc\n");
    run("add", ".");
    run("commit", "-q", "-m", "init");
    const base = (await git(repo, ["rev-parse", "HEAD"])).stdout;
    writeFileSync(join(repo, "committed.txt"), "1\n2\n");
    run("add", ".");
    run("commit", "-q", "-m", "work");
    writeFileSync(join(repo, "kept.txt"), "a\nB\n");
    writeFileSync(join(repo, "new.txt"), "x\ny");
    writeFileSync(join(repo, "blob.bin"), new Uint8Array([0, 1, 2]));
    expect(await changedFiles(repo, base)).toEqual({
      files: [
        { path: "blob.bin", added: null, removed: null },
        { path: "committed.txt", added: 2, removed: 0 },
        { path: "kept.txt", added: 1, removed: 2 },
        { path: "new.txt", added: 2, removed: 0 },
      ],
      total: 4,
    });
  });

  test("is null outside a git repository", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-lot-changes-"));
    dirs.push(dir);
    expect(await changedFiles(dir, "HEAD")).toBeNull();
  });
});
