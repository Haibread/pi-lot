import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { LinkStore } from "@pi-lot/protocol/link";

export type StoredStatus = "running" | "idle" | "exited";

export interface StoredSession {
  sessionId: string;
  cwd: string;
  label: string | null;
  readOnly: boolean;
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

// The worker's durable state: its sessions, its "always" grants and its link to the hub, in one
// SQLite file.
export class WorkerStore implements GrantStore {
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
    this.#db.run(`CREATE TABLE IF NOT EXISTS grants (
      rule_id TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      granted_at TEXT NOT NULL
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
        },
        []
      >(
        "SELECT session_id, cwd, label, read_only, status, base_commit FROM sessions ORDER BY created_at",
      )
      .all()
      .map((row) => ({
        sessionId: row.session_id,
        cwd: row.cwd,
        label: row.label,
        readOnly: row.read_only === 1,
        status: row.status,
        baseCommit: row.base_commit,
      }));
  }

  addSession(session: StoredSession): void {
    this.#db
      .query(
        "INSERT INTO sessions (session_id, cwd, label, read_only, status, base_commit, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        session.sessionId,
        session.cwd,
        session.label,
        session.readOnly ? 1 : 0,
        session.status,
        session.baseCommit,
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
}
