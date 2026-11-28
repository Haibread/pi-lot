import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkerEvent } from "@pi-lot/protocol";
import { isWithin, READ_ONLY_TOOLS, Sessions } from "../src/sessions.ts";

const FAKE_PI = join(import.meta.dir, "fixtures", "fake-pi.ts");

let root: string;
let allowed: string;
let outside: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-lot-worker-"));
  allowed = join(root, "allowed");
  outside = join(root, "outside");
  mkdirSync(join(allowed, "repo"), { recursive: true });
  mkdirSync(outside);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function harness() {
  const events: WorkerEvent[] = [];
  let notify = () => {};
  const sessions = new Sessions({
    piBin: FAKE_PI,
    allowedDirs: [allowed],
    emit: (event) => {
      events.push(event);
      notify();
    },
  });
  const waitFor = (type: WorkerEvent["type"]) =>
    new Promise<WorkerEvent>((resolve) => {
      const check = () => {
        const found = events.find((event) => event.type === type);
        if (found) {
          resolve(found);
        }
      };
      notify = check;
      check();
    });
  return { sessions, events, waitFor };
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
  test("runs a read-only session in an allowed directory and reports its answer", async () => {
    const { sessions, events, waitFor } = harness();
    await sessions.create({ sessionId: "s1", cwd: join(allowed, "repo"), prompt: "hello" });
    const finished = await waitFor("session.finished");
    expect(events[0]).toMatchObject({ type: "session.started", body: { sessionId: "s1" } });
    expect(finished.body).toMatchObject({ sessionId: "s1" });
    const excerpt = (finished as WorkerEvent<"session.finished">).body.excerpt;
    expect(excerpt).toContain("echo: hello");
    expect(excerpt).toContain(`--tools ${READ_ONLY_TOOLS.join(",")}`);
    expect(excerpt).toContain("--no-approve");
    expect(sessions.list()).toEqual([
      { sessionId: "s1", cwd: expect.stringContaining("repo"), status: "idle" },
    ]);
    await sessions.stopAll();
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
    await sessions.create({ sessionId: "s1", cwd: allowed, prompt: "one" });
    await waitFor("session.finished");
    await sessions.create({ sessionId: "s1", cwd: allowed, prompt: "two" });
    expect(events.at(-1)).toEqual({
      type: "session.error",
      body: { sessionId: "s1", message: "a session with this id already exists" },
    });
    await sessions.stopAll();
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
