import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinkStore } from "../src/link.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function file(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-lot-link-"));
  dirs.push(dir);
  return join(dir, "link.db");
}

describe("DurableQueue", () => {
  test("numbers messages from 1 and keeps them until acknowledged", () => {
    const queue = new LinkStore(new Database(":memory:")).queue("hub");
    const first = queue.enqueue("session.started", { sessionId: "s-1", cwd: "/r" });
    const second = queue.enqueue("session.finished", { sessionId: "s-1", excerpt: "x" });
    expect(first).toMatchObject({ ok: true, seq: 1 });
    expect(second).toMatchObject({ ok: true, seq: 2 });
    expect(queue.unacknowledged().map((e) => JSON.parse(e).seq)).toEqual([1, 2]);
    queue.ack(1);
    expect(queue.unacknowledged().map((e) => JSON.parse(e).seq)).toEqual([2]);
  });

  test("refuses new messages when full", () => {
    const queue = new LinkStore(new Database(":memory:"), 2).queue("hub");
    queue.enqueue("a", {});
    queue.enqueue("b", {});
    expect(queue.enqueue("c", {})).toEqual({ ok: false });
    queue.ack(1);
    expect(queue.enqueue("c", {})).toMatchObject({ ok: true, seq: 3 });
  });

  test("tells a new message from a duplicate", () => {
    const queue = new LinkStore(new Database(":memory:")).queue("hub");
    expect(queue.isNew(1)).toBe(true);
    queue.markReceived(1);
    expect(queue.isNew(1)).toBe(false);
    queue.markReceived(3);
    queue.markReceived(2);
    expect(queue.lastReceived()).toBe(3);
  });

  test("survives a restart: numbering, pending messages and received state", () => {
    const path = file();
    const before = new LinkStore(new Database(path)).queue("dev-laptop");
    before.enqueue("session.create", { sessionId: "s-1" });
    before.enqueue("session.send", { sessionId: "s-1", text: "hi" });
    before.ack(1);
    before.markReceived(7);
    const after = new LinkStore(new Database(path)).queue("dev-laptop");
    expect(after.unacknowledged().map((e) => JSON.parse(e).type)).toEqual(["session.send"]);
    expect(after.enqueue("session.abort", { sessionId: "s-1" })).toMatchObject({ seq: 3 });
    expect(after.lastReceived()).toBe(7);
  });

  test("keeps peers apart", () => {
    const store = new LinkStore(new Database(":memory:"));
    store.queue("a").enqueue("x", {});
    expect(store.queue("b").unacknowledged()).toEqual([]);
    expect(store.queue("b").enqueue("y", {})).toMatchObject({ seq: 1 });
  });
});
