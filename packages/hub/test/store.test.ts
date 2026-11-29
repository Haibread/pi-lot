import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";

describe("archive tables", () => {
  test("are dropped from a database that had them, with what they held", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-lot-store-"));
    const path = join(dir, "hub.db");
    new Store(path).close();
    const db = new Database(path);
    const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
    db.run(`CREATE TABLE messages (id INTEGER PRIMARY KEY, text TEXT);
            CREATE TABLE results (id INTEGER PRIMARY KEY, text TEXT);
            CREATE VIRTUAL TABLE messages_fts USING fts5(text);
            CREATE VIRTUAL TABLE results_fts USING fts5(text);
            INSERT INTO messages (text) VALUES ('kept cobalt');
            PRAGMA user_version = ${(version?.user_version ?? 0) - 1};`);
    db.close();
    new Store(path).close();
    const reopened = new Database(path);
    const tables = reopened
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name);
    reopened.close();
    expect(tables.filter((name) => /^(messages|results)/.test(name))).toEqual([]);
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

  test("go with the passkey that created them", () => {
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
            DROP TABLE waiting; DROP TABLE terminal_tokens;
            CREATE TABLE messages (id INTEGER PRIMARY KEY, text TEXT);
            CREATE TABLE results (id INTEGER PRIMARY KEY, text TEXT);
            CREATE VIRTUAL TABLE messages_fts USING fts5(text);
            CREATE VIRTUAL TABLE results_fts USING fts5(text);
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
