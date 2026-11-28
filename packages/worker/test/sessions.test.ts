import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkerEvent } from "@pi-lot/protocol";
import { Approvals } from "../src/approvals.ts";
import { WorkerPolicy } from "../src/policy-state.ts";
import { isWithin, READ_ONLY_TOOLS, Sessions } from "../src/sessions.ts";
import { WorkerStore } from "../src/store.ts";
import { EXTENSION_PATH } from "../src/worker.ts";
import { currentBranch } from "../src/worktrees.ts";

const FAKE_PI = join(import.meta.dir, "fixtures", "fake-pi.ts");
const GIT_ENV = {
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

let root: string;
let allowed: string;
let repo: string;
let outside: string;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-lot-worker-"));
  allowed = join(root, "allowed");
  repo = join(allowed, "repo");
  outside = join(root, "outside");
  mkdirSync(repo, { recursive: true });
  mkdirSync(outside);
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["commit", "-q", "--allow-empty", "-m", "init"],
  ]) {
    Bun.spawnSync(["git", ...args], { cwd: repo, env: { ...process.env, ...GIT_ENV } });
  }
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
  rmSync(root, { recursive: true, force: true });
});

function harness(store = new WorkerStore(":memory:")) {
  const events: WorkerEvent[] = [];
  let notify = () => {};
  const emit = (event: WorkerEvent) => {
    events.push(event);
    notify();
  };
  const approvals = new Approvals({
    policy: new WorkerPolicy({ name: "dev-1" }),
    currentBranch,
    emit,
  });
  approvals.start();
  const sessions = new Sessions({
    piBin: FAKE_PI,
    allowedDirs: [allowed],
    worktreeRoot: join(root, "worktrees"),
    extensionPath: EXTENSION_PATH,
    binDir: join(root, "bin"),
    approvals,
    store,
    emit,
  });
  cleanups.push(async () => {
    await sessions.stopAll();
    await approvals.stop();
  });
  const waitFor = <T extends WorkerEvent["type"]>(type: T) =>
    new Promise<WorkerEvent<T>>((resolve) => {
      const check = () => {
        const found = events.find((event) => event.type === type);
        if (found) {
          resolve(found as WorkerEvent<T>);
        }
      };
      notify = check;
      check();
    });
  return { sessions, approvals, events, waitFor };
}

describe("isWithin", () => {
  test("accepts the root and its descendants only", () => {
    expect(isWithin("/a/b", "/a/b")).toBe(true);
    expect(isWithin("/a/b/c", "/a/b")).toBe(true);
    expect(isWithin("/a/bc", "/a/b")).toBe(false);
    expect(isWithin("/a", "/a/b")).toBe(false);
  });
});

describe("Sessions", () => {
  test("runs a read-only session in place, with the read tools and the gate", async () => {
    const { sessions, events, waitFor } = harness();
    await sessions.create({ sessionId: "s1", cwd: repo, prompt: "hello", readOnly: true });
    const finished = await waitFor("session.finished");
    expect(events[0]).toMatchObject({ type: "session.started", body: { sessionId: "s1" } });
    const { excerpt } = finished.body;
    expect(excerpt).toContain("echo: hello");
    expect(excerpt).toContain(`(cwd ${repo},`);
    expect(excerpt).toContain(`--tools ${READ_ONLY_TOOLS.join(",")}`);
    expect(excerpt).toContain(`-e ${EXTENSION_PATH} --no-approve`);
    expect(excerpt).toContain("gate set");
    expect(excerpt).toContain(`pi ${join(root, "bin", "pi")})`);
    expect(sessions.list()).toEqual([{ sessionId: "s1", cwd: repo, status: "idle" }]);
  });

  test("runs a writing session in a worktree of its own, never in the checkout", async () => {
    const { sessions, waitFor } = harness();
    await sessions.create({ sessionId: "s2", cwd: repo, prompt: "hello" });
    const started = await waitFor("session.started");
    const worktree = join(root, "worktrees", "repo", "s2");
    expect(started.body.cwd).toBe(worktree);
    expect(await currentBranch(worktree)).toBe("pi-lot/s2");
    expect(await currentBranch(repo)).toBe("main");
    const { excerpt } = (await waitFor("session.finished")).body;
    expect(excerpt).not.toContain("--tools");
  });

  test("streams a writing session's tool calls, text, changed files and context", async () => {
    const store = new WorkerStore(":memory:");
    const { sessions, events, waitFor } = harness(store);
    await sessions.create({ sessionId: "s2w", cwd: repo, prompt: "write: notes.txt" });
    await waitFor("session.finished");
    const until = async (check: () => boolean) => {
      while (!check()) {
        await Bun.sleep(10);
      }
    };
    const batches = () =>
      events.flatMap((event) => (event.type === "session.activity" ? [event.body] : []));
    await until(() => batches().some((body) => body.changes !== undefined));
    const all = batches();
    expect(all.flatMap((body) => body.events)).toEqual([
      expect.objectContaining({
        kind: "tool",
        tool: "write",
        input: "notes.txt",
        status: "ok",
        output: "Wrote 3 lines to notes.txt",
      }),
      expect.objectContaining({ kind: "text", text: "wrote notes.txt" }),
    ]);
    expect(all.find((body) => body.changes)?.changes).toEqual({
      files: [{ path: "notes.txt", added: 3, removed: 0 }],
      total: 1,
    });
    expect(all.find((body) => body.context)?.context).toEqual({
      tokens: 41_000,
      window: 200_000,
      percent: 20.5,
    });
    expect(all.find((body) => body.turn?.endedAt)?.turn?.startedAt).toBeString();
    expect(store.sessions()[0]?.baseCommit).toMatch(/^[0-9a-f]{40}$/);
  });

  test("cuts the worktree from the base branch it is asked for", async () => {
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", ...args], { cwd: repo, env: { ...process.env, ...GIT_ENV } });
    git("checkout", "-q", "-b", "release");
    git("commit", "-q", "--allow-empty", "-m", "release");
    git("checkout", "-q", "main");
    const { sessions, waitFor } = harness();
    await sessions.create({ sessionId: "s2b", cwd: repo, prompt: "hello", baseBranch: "release" });
    const started = await waitFor("session.started");
    const head = Bun.spawnSync(["git", "log", "-1", "--format=%s"], { cwd: started.body.cwd });
    expect(head.stdout.toString().trim()).toBe("release");
    await waitFor("session.finished");
  });

  test("reports a base branch the repository does not have", async () => {
    const { sessions, waitFor } = harness();
    await sessions.create({ sessionId: "s2c", cwd: repo, prompt: "hello", baseBranch: "nope" });
    const error = await waitFor("session.error");
    expect(error.body.message).toBe(
      `could not create a worktree for ${repo}: base branch nope not found`,
    );
  });

  test("holds a push to main until the user approves it", async () => {
    const { sessions, approvals, waitFor } = harness();
    await sessions.create({
      sessionId: "s3",
      cwd: repo,
      prompt: "bash: git push origin HEAD:main",
    });
    const requested = await waitFor("approval.requested");
    expect(requested.body).toMatchObject({
      sessionId: "s3",
      tool: "bash",
      command: "git push origin HEAD:main",
      rule: { id: "push-protected-branch" },
      sensitive: true,
      scopes: ["once"],
    });
    approvals.answer({
      requestId: requested.body.requestId,
      commandHash: requested.body.commandHash,
      decision: "approve",
      scope: "once",
    });
    expect((await waitFor("session.finished")).body.excerpt).toBe("ran it");
    expect((await waitFor("approval.resolved")).body.outcome).toBe("approved");
  });

  test("a denied push is blocked with the reason", async () => {
    const { sessions, approvals, waitFor } = harness();
    await sessions.create({ sessionId: "s4", cwd: repo, prompt: "bash: git push origin main" });
    const { requestId, commandHash } = (await waitFor("approval.requested")).body;
    approvals.answer({ requestId, commandHash, decision: "deny", scope: "once" });
    expect((await waitFor("session.finished")).body.excerpt).toBe(
      "blocked: The user denied this command.",
    );
  });

  test("aborting the session cancels the approval it waits for", async () => {
    const { sessions, waitFor } = harness();
    await sessions.create({ sessionId: "s5", cwd: repo, prompt: "bash: git push origin main" });
    await waitFor("approval.requested");
    await sessions.abort({ sessionId: "s5" });
    expect((await waitFor("approval.resolved")).body.outcome).toBe("cancelled");
    expect((await waitFor("session.finished")).body.excerpt).toStartWith("blocked:");
  });

  test("refuses a directory outside the allowed ones", async () => {
    const { sessions, events } = harness();
    await sessions.create({ sessionId: "s1", cwd: outside, prompt: "hello" });
    expect(events).toEqual([
      {
        type: "session.error",
        body: { sessionId: "s1", message: `${outside} is not inside an allowed directory` },
      },
    ]);
    expect(sessions.list()).toEqual([]);
  });

  test("refuses a symlink that escapes an allowed directory", async () => {
    const link = join(allowed, "escape");
    symlinkSync(outside, link);
    const { sessions, events } = harness();
    await sessions.create({ sessionId: "s1", cwd: link, prompt: "hello" });
    expect(events[0]?.type).toBe("session.error");
  });

  test("ignores a second create for a session it already has, as a resent command", async () => {
    const { sessions, events, waitFor } = harness();
    await sessions.create({ sessionId: "s1", cwd: allowed, prompt: "one", readOnly: true });
    await waitFor("session.finished");
    const before = events.length;
    await sessions.create({ sessionId: "s1", cwd: allowed, prompt: "two", readOnly: true });
    expect(events.length).toBe(before);
    expect(sessions.list()).toHaveLength(1);
  });

  test("reports a message sent to an unknown session", async () => {
    const { sessions, events } = harness();
    await sessions.send({ sessionId: "nope", text: "hi" });
    expect(events).toEqual([
      {
        type: "session.error",
        body: { sessionId: "nope", message: "no running session with this id" },
      },
    ]);
  });
});

describe("Sessions across a worker restart", () => {
  test("a session comes back dormant and resumes its Pi session on the next message", async () => {
    const store = new WorkerStore(join(root, "worker.db"));
    const first = harness(store);
    await first.sessions.create({ sessionId: "s7", cwd: repo, prompt: "one", readOnly: true });
    await first.waitFor("session.finished");
    await first.sessions.stopAll();

    const second = harness(store);
    expect(second.sessions.list()).toEqual([{ sessionId: "s7", cwd: repo, status: "idle" }]);
    await second.sessions.send({ sessionId: "s7", text: "two" });
    const { excerpt } = (await second.waitFor("session.finished")).body;
    expect(excerpt).toContain("echo: two");
    expect(excerpt).toContain("--session-id s7");
  });

  test("a session that was mid-turn is reported interrupted", () => {
    const store = new WorkerStore(":memory:");
    store.addSession({
      sessionId: "s8",
      cwd: repo,
      label: null,
      readOnly: true,
      status: "running",
      baseCommit: null,
      dir: repo,
    });
    const { events, sessions } = harness(store);
    expect(events).toEqual([
      {
        type: "session.interrupted",
        body: { sessionId: "s8", reason: "the worker restarted during a turn" },
      },
    ]);
    expect(sessions.list()[0]?.status).toBe("idle");
  });

  test("Pi exiting while the finished turn is reported is an error, not an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    cleanups.push(async () => void process.off("unhandledRejection", record));
    const { sessions, events, waitFor } = harness();
    await sessions.create({
      sessionId: "s10",
      cwd: repo,
      prompt: "exit-on-report",
      readOnly: true,
    });
    expect((await waitFor("session.error")).body.message).toBe("pi exited with code 3");
    await Bun.sleep(50);
    expect(unhandled).toEqual([]);
    expect(events.some((event) => event.type === "session.finished")).toBe(false);
  });

  test("while draining, new work is refused", async () => {
    const { sessions, events } = harness();
    await sessions.drain(0);
    await sessions.create({ sessionId: "s9", cwd: repo, prompt: "hi", readOnly: true });
    expect(events.at(-1)).toMatchObject({
      type: "session.error",
      body: { sessionId: "s9", message: expect.stringContaining("restarting") },
    });
  });
});
