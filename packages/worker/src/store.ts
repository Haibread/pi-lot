import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { AppliedPolicy } from "@pi-lot/protocol";
import { LinkStore } from "@pi-lot/protocol/link";
import { policyHash } from "@pi-lot/protocol/policy-hash";
import type { PolicyStore } from "./policy-state.ts";

export type StoredStatus = "running" | "idle" | "exited";

export interface StoredSession {
  sessionId: string;
  cwd: string;
  label: string | null;
  readOnly: boolean;
  // The directory the hub asked for, symbolic links resolved: its policy profile applies.
  dir: string;
  status: StoredStatus;
  // The commit a writing session's worktree started from, which its changes are counted against.
  baseCommit: string | null;
}

// An "always" grant: the rule's description is kept as it read when the user granted it.
export interface StoredGrant {
  ruleId: string;
  description: string;
  grantedAt: string;
}

export interface GrantStore {
  grants(): StoredGrant[];
  addGrant(grant: StoredGrant): void;
  removeGrant(ruleId: string): boolean;
}

// The worker's durable state: its sessions, its "always" grants, the policy it applies and its
// link to the hub, in one SQLite file.
export class WorkerStore implements GrantStore, PolicyStore {
  readonly link: LinkStore;
  readonly #db: Database;

  constructor(path: string, queueLimit?: number) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.#db = new Database(path, { create: true, strict: true });
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run(`CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      label TEXT,
      read_only INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`);
    const columns = this.#db.query<{ name: string }, []>("PRAGMA table_info(sessions)").all();
    if (!columns.some((column) => column.name === "base_commit")) {
      this.#db.run("ALTER TABLE sessions ADD COLUMN base_commit TEXT");
    }
    if (!columns.some((column) => column.name === "dir")) {
      this.#db.run("ALTER TABLE sessions ADD COLUMN dir TEXT");
    }
    this.#db.run(`CREATE TABLE IF NOT EXISTS grants (
      rule_id TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      granted_at TEXT NOT NULL
    )`);
    this.#db.run(`CREATE TABLE IF NOT EXISTS policy (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      applied TEXT NOT NULL
    )`);
    this.link = new LinkStore(this.#db, queueLimit);
  }

  close(): void {
    this.#db.close();
  }

  sessions(): StoredSession[] {
    return this.#db
      .query<
        {
          session_id: string;
          cwd: string;
          label: string | null;
          read_only: number;
          status: StoredStatus;
          base_commit: string | null;
          dir: string | null;
        },
        []
      >(
        "SELECT session_id, cwd, label, read_only, status, base_commit, dir FROM sessions ORDER BY created_at",
      )
      .all()
      .map((row) => ({
        sessionId: row.session_id,
        cwd: row.cwd,
        label: row.label,
        readOnly: row.read_only === 1,
        status: row.status,
        baseCommit: row.base_commit,
        dir: row.dir ?? row.cwd,
      }));
  }

  addSession(session: StoredSession): void {
    this.#db
      .query(
        "INSERT INTO sessions (session_id, cwd, label, read_only, status, base_commit, dir, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        session.sessionId,
        session.cwd,
        session.label,
        session.readOnly ? 1 : 0,
        session.status,
        session.baseCommit,
        session.dir,
        Date.now(),
      );
  }

  setStatus(sessionId: string, status: StoredStatus): void {
    this.#db.query("UPDATE sessions SET status = ? WHERE session_id = ?").run(status, sessionId);
  }

  grants(): StoredGrant[] {
    return this.#db
      .query<{ rule_id: string; description: string; granted_at: string }, []>(
        "SELECT rule_id, description, granted_at FROM grants ORDER BY granted_at",
      )
      .all()
      .map((row) => ({
        ruleId: row.rule_id,
        description: row.description,
        grantedAt: row.granted_at,
      }));
  }

  addGrant(grant: StoredGrant): void {
    this.#db
      .query("INSERT OR REPLACE INTO grants (rule_id, description, granted_at) VALUES (?, ?, ?)")
      .run(grant.ruleId, grant.description, grant.grantedAt);
  }

  removeGrant(ruleId: string): boolean {
    return this.#db.query("DELETE FROM grants WHERE rule_id = ?").run(ruleId).changes > 0;
  }

  // A row that no longer parses or whose hash does not match is ignored: the hub pushes its
  // policy again on the next connection.
  policy(): AppliedPolicy | null {
    const row = this.#db
      .query<{ applied: string }, []>("SELECT applied FROM policy WHERE id = 1")
      .get();
    if (!row) {
      return null;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(row.applied);
    } catch {
      return null;
    }
    const parsed = AppliedPolicy.safeParse(raw);
    return parsed.success && policyHash(parsed.data.policy) === parsed.data.hash
      ? parsed.data
      : null;
  }

  setPolicy(policy: AppliedPolicy): void {
    this.#db
      .query("INSERT OR REPLACE INTO policy (id, applied) VALUES (1, ?)")
      .run(JSON.stringify(policy));
  }
}
