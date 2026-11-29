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
}

// The worker's durable state: its sessions and its link to the hub, in one SQLite file.
export class WorkerStore {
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
    // Left by earlier versions of the worker; nothing reads them.
    this.#db.run("DROP TABLE IF EXISTS grants");
    this.#db.run("DROP TABLE IF EXISTS policy");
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
        },
        []
      >("SELECT session_id, cwd, label, read_only, status FROM sessions ORDER BY created_at")
      .all()
      .map((row) => ({
        sessionId: row.session_id,
        cwd: row.cwd,
        label: row.label,
        readOnly: row.read_only === 1,
        status: row.status,
      }));
  }

  addSession(session: StoredSession): void {
    this.#db
      .query(
        "INSERT INTO sessions (session_id, cwd, label, read_only, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        session.sessionId,
        session.cwd,
        session.label,
        session.readOnly ? 1 : 0,
        session.status,
        Date.now(),
      );
  }

  setStatus(sessionId: string, status: StoredStatus): void {
    this.#db.query("UPDATE sessions SET status = ? WHERE session_id = ?").run(status, sessionId);
  }
}
