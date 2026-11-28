import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkerEvent } from "@pi-lot/protocol";
import { Approvals } from "../src/approvals.ts";
import { DEV_DEFAULT_POLICY } from "../src/policy.ts";
import { isWithin, READ_ONLY_TOOLS, Sessions } from "../src/sessions.ts";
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

function harness() {
  const events: WorkerEvent[] = [];
  let notify = () => {};
  const emit = (event: WorkerEvent) => {
    events.push(event);
    notify();
  };
  const approvals = new Approvals({ policy: DEV_DEFAULT_POLICY, currentBranch, emit });
  approvals.start();
  const sessions = new Sessions({
    piBin: FAKE_PI,
    allowedDirs: [allowed],
    worktreeRoot: join(root, "worktrees"),
    extensionPath: EXTENSION_PATH,
    approvals,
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

  test("refuses a second session with the same id", async () => {
    const { sessions, events, waitFor } = harness();
    await sessions.create({ sessionId: "s1", cwd: allowed, prompt: "one", readOnly: true });
    await waitFor("session.finished");
    await sessions.create({ sessionId: "s1", cwd: allowed, prompt: "two", readOnly: true });
    expect(events.at(-1)).toEqual({
      type: "session.error",
      body: { sessionId: "s1", message: "a session with this id already exists" },
    });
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
