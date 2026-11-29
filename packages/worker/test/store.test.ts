import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkerStore } from "../src/store.ts";

describe("WorkerStore", () => {
  test("keeps the sessions of an earlier database and drops its grants and policy", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-lot-worker-store-"));
    const path = join(dir, "worker.db");
    const earlier = new Database(path);
    earlier.run(`CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY, cwd TEXT NOT NULL, label TEXT, read_only INTEGER NOT NULL,
      status TEXT NOT NULL, created_at INTEGER NOT NULL, base_commit TEXT, dir TEXT
    );
    INSERT INTO sessions VALUES ('s1', '/srv/app', NULL, 1, 'idle', 1, NULL, '/srv/app');
    CREATE TABLE grants (rule_id TEXT PRIMARY KEY, description TEXT, granted_at TEXT);
    CREATE TABLE policy (id INTEGER PRIMARY KEY, applied TEXT, resolved TEXT);`);
    earlier.close();

    const store = new WorkerStore(path);
    expect(store.sessions()).toEqual([
      {
        sessionId: "s1",
        cwd: "/srv/app",
        label: null,
        readOnly: true,
        status: "idle",
        baseCommit: null,
      },
    ]);
    store.close();
    const reopened = new Database(path);
    const tables = reopened
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name);
    reopened.close();
    expect(tables).not.toContain("grants");
    expect(tables).not.toContain("policy");
    rmSync(dir, { recursive: true, force: true });
  });
});
