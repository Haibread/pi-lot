import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";

describe("conversation history", () => {
  const entry = (at: number, text: string) => ({
    at,
    kind: "user" as const,
    channel: "web",
    text,
  });

  test("returns the last entries oldest first", () => {
    const store = new Store(":memory:");
    for (const [at, text] of [
      [10, "a"],
      [20, "b"],
      [30, "c"],
    ] as const) {
      store.append(entry(at, text));
    }
    expect(store.recent(2).map((e) => e.text)).toEqual(["b", "c"]);
    expect(store.recent(10).map((e) => e.text)).toEqual(["a", "b", "c"]);
  });

  test("returns the entries of a time range, end excluded", () => {
    const store = new Store(":memory:");
    store.append(entry(10, "a"));
    store.append({ at: 20, kind: "notice", channel: null, text: "b" });
    store.append(entry(30, "c"));
    expect(store.between(10, 30)).toMatchObject([
      entry(10, "a"),
      { at: 20, kind: "notice", channel: null, text: "b" },
    ]);
  });
});

describe("feedback", () => {
  const reply = { at: 10, kind: "reply" as const, channel: "web", text: "Done." };

  test("keeps the verdict with the reply and withdraws it on request", () => {
    const store = new Store(":memory:");
    const id = store.append(reply);
    expect(store.rate(id, { rating: "down", comment: "wrong poste" }, 20)).toBe(true);
    expect(store.recent(1)[0]).toMatchObject({
      id,
      feedback: { rating: "down", comment: "wrong poste" },
    });
    expect(store.rate(id, null, 30)).toBe(true);
    expect(store.recent(1)[0]?.feedback).toBeUndefined();
  });

  test("rates only replies", () => {
    const store = new Store(":memory:");
    const id = store.append({ ...reply, kind: "user" });
    expect(store.rate(id, { rating: "up", comment: null }, 20)).toBe(false);
    expect(store.rate(999, { rating: "up", comment: null }, 20)).toBe(false);
  });

  test("counts the verdicts given since a time", () => {
    const store = new Store(":memory:");
    const [a, b, c] = [store.append(reply), store.append(reply), store.append(reply)] as [
      number,
      number,
      number,
    ];
    store.rate(a, { rating: "up", comment: null }, 5);
    store.rate(b, { rating: "up", comment: null }, 50);
    store.rate(c, { rating: "down", comment: null }, 60);
    expect(store.feedbackSince(10)).toEqual({ up: 1, down: 1 });
    expect(new Store(":memory:").feedbackSince(0)).toEqual({ up: 0, down: 0 });
  });
});

describe("archive", () => {
  const result = (at: number, text: string) => ({
    at,
    sessionId: "s-1",
    worker: "dev-1",
    kind: "finished" as const,
    text,
  });

  test("finds messages and results by their words, accents folded, best match first", () => {
    const store = new Store(":memory:");
    store.append({ at: 10, kind: "user", channel: "web", text: "Le déploiement a échoué" });
    store.append({ at: 20, kind: "reply", channel: "web", text: "Nothing about it" });
    store.appendResult(result(30, "deploiement deploiement: the script is fixed"));
    expect(store.search('"deploiement"', 10)).toEqual([
      {
        source: "result",
        at: 30,
        kind: "finished",
        sessionId: "s-1",
        worker: "dev-1",
        text: "deploiement deploiement: the script is fixed",
      },
      { source: "message", at: 10, kind: "user", channel: "web", text: "Le déploiement a échoué" },
    ]);
    expect(store.search('"deploiement"', 1)).toHaveLength(1);
    expect(store.search('"absent"', 10)).toEqual([]);
  });

  test("returns a snippet around the words of a long text", () => {
    const store = new Store(":memory:");
    store.appendResult(result(10, `${"filler ".repeat(500)}needle ${"filler ".repeat(500)}`));
    const [hit] = store.search('"needle"', 10);
    expect(hit?.text).toContain("needle");
    expect(hit?.text.length).toBeLessThan(500);
  });

  test("purges what is older than a time, from the tables and the index", () => {
    const store = new Store(":memory:");
    store.append({ at: 10, kind: "user", channel: "web", text: "old cobalt" });
    store.appendResult(result(15, "old cobalt result"));
    store.append({ at: 20, kind: "user", channel: "web", text: "new cobalt" });
    expect(store.purgeBefore(20)).toEqual({ messages: 1, results: 1 });
    expect(store.search('"cobalt"', 10).map((hit) => hit.text)).toEqual(["new cobalt"]);
    expect(store.recent(10).map((entry) => entry.text)).toEqual(["new cobalt"]);
  });

  test("indexes the messages kept before the archive existed", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-lot-store-"));
    const path = join(dir, "hub.db");
    new Store(path).close();
    const db = new Database(path);
    db.run(`DROP TRIGGER messages_fts_insert; DROP TRIGGER messages_fts_delete;
            DROP TRIGGER results_fts_insert; DROP TRIGGER results_fts_delete;
            DROP TABLE messages_fts; DROP TABLE results_fts; DROP TABLE results;
            ALTER TABLE passkeys DROP COLUMN last_used_at;
            ALTER TABLE web_sessions DROP COLUMN passkey_id; DROP TABLE discord_threads;
            DROP TABLE waiting; DROP TABLE terminal_tokens; DROP TABLE changes;
            ALTER TABLE messages DROP COLUMN rating; ALTER TABLE messages DROP COLUMN rating_comment;
            ALTER TABLE messages DROP COLUMN rated_at;
            PRAGMA user_version = 6;`);
    db.run(
      "INSERT INTO messages (at, kind, channel, text) VALUES (10, 'user', 'web', 'kept cobalt')",
    );
    db.close();
    const store = new Store(path);
    expect(store.search('"cobalt"', 10).map((hit) => hit.text)).toEqual(["kept cobalt"]);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("waiting requests", () => {
  test("survive a restart until removed", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-lot-store-"));
    const path = join(dir, "hub.db");
    const request = {
      id: "w-1",
      createdAt: 1000,
      workstations: ["dev-1", "dev-2"],
      project: null,
      cwd: "/srv/repos/app",
      prompt: "run the benchmarks",
      label: null,
      readOnly: true,
      conversation: "web:c1",
    };
    const first = new Store(path);
    first.addWaiting(request);
    first.close();
    const second = new Store(path);
    expect(second.waiting()).toEqual([request]);
    second.removeWaiting("w-1");
    expect(second.waiting()).toEqual([]);
    second.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("terminal tokens", () => {
  test("keep a hash, record their use, and are gone once removed", () => {
    const store = new Store(":memory:");
    store.addTerminal({
      id: "t-1",
      name: "laptop",
      tokenHash: "h-1",
      createdAt: 10,
      passkeyId: "a",
    });
    expect(store.terminals()).toEqual([
      { id: "t-1", name: "laptop", createdAt: 10, lastUsedAt: null },
    ]);
    expect(store.useTerminal("unknown", 20)).toBeNull();
    expect(store.useTerminal("h-1", 20)).toEqual({
      id: "t-1",
      name: "laptop",
      createdAt: 10,
      lastUsedAt: 20,
    });
    expect(store.terminals()[0]?.lastUsedAt).toBe(20);
    expect(store.removeTerminal("t-1")).toBe(true);
    expect(store.removeTerminal("t-1")).toBe(false);
    expect(store.useTerminal("h-1", 30)).toBeNull();
    store.close();
  });

  test("go with the passkey that created them, and all at once on request", () => {
    const store = new Store(":memory:");
    const passkey = (id: string) => ({
      id,
      publicKey: new Uint8Array(1),
      counter: 0,
      transports: [],
    });
    store.addPasskey(passkey("a"));
    store.addPasskey(passkey("b"));
    store.addTerminal({ id: "t-a", name: "a", tokenHash: "h-a", createdAt: 1, passkeyId: "a" });
    store.addTerminal({ id: "t-b", name: "b", tokenHash: "h-b", createdAt: 2, passkeyId: "b" });
    expect(store.removePasskey("a")).toBe("removed");
    expect(store.terminals().map((t) => t.id)).toEqual(["t-b"]);
    store.removeTerminals();
    expect(store.terminals()).toEqual([]);
    store.close();
  });
});

describe("passkeys", () => {
  test("the upgrade ends the sessions opened before they named their passkey", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-lot-store-"));
    const path = join(dir, "hub.db");
    new Store(path).close();
    const db = new Database(path);
    db.run(`ALTER TABLE passkeys DROP COLUMN last_used_at;
            ALTER TABLE web_sessions DROP COLUMN passkey_id; DROP TABLE discord_threads;
            DROP TABLE waiting; DROP TABLE terminal_tokens; DROP TABLE changes;
            ALTER TABLE messages DROP COLUMN rating; ALTER TABLE messages DROP COLUMN rating_comment;
            ALTER TABLE messages DROP COLUMN rated_at;
            PRAGMA user_version = 7;`);
    db.query("INSERT INTO web_sessions (token_hash, expires_at) VALUES (?, ?)").run(
      "old",
      Date.now() + 60_000,
    );
    db.close();
    const store = new Store(path);
    expect(store.webSession("old")).toBeUndefined();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("removing a passkey removes the sessions it opened, and keeps the last one", () => {
    const store = new Store(":memory:");
    const passkey = (id: string) => ({
      id,
      publicKey: new Uint8Array(1),
      counter: 0,
      transports: [],
    });
    store.addPasskey(passkey("a"));
    expect(store.removePasskey("a")).toBe("last");
    store.addPasskey(passkey("b"));
    store.addWebSession("by-a", Date.now() + 60_000, "a");
    store.addWebSession("by-b", Date.now() + 60_000, "b");
    expect(store.removePasskey("c")).toBe("unknown");
    expect(store.removePasskey("a")).toBe("removed");
    expect(store.webSession("by-a")).toBeUndefined();
    expect(store.webSession("by-b")).toEqual({ passkeyId: "b" });
    expect(store.passkeys().map((p) => p.id)).toEqual(["b"]);
    store.close();
  });

  test("keeps a thread link until it is removed", () => {
    const store = new Store(":memory:");
    store.addThread({ threadId: "t1", channelId: "c1", sessionId: "s-1" });
    store.addThread({ threadId: "t2", channelId: "c1", sessionId: "s-2" });
    store.removeThread("t1");
    expect(store.threads()).toEqual([{ threadId: "t2", channelId: "c1", sessionId: "s-2" }]);
    store.close();
  });
});
