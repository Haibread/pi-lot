import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { type Feedback, type HistoryEntry, ProposalChange } from "@pi-lot/protocol";
import { LinkStore } from "@pi-lot/protocol/link";
import type { ArchivedResult, ArchiveHit, ArchiveStore } from "./archive.ts";
import type { SpendLedger } from "./budget.ts";
import type { ThreadLink, ThreadStore } from "./channels/discord.ts";
import type { ConversationHistory } from "./hub.ts";
import type { ChangeJournal, ChangeRecord } from "./proposals.ts";
import type { SessionPersistence, SessionRecord } from "./registry.ts";
import type { WaitingPersistence, WaitingRequest } from "./waiting.ts";

export type WorkstationStatus = "pending" | "approved" | "revoked";

export interface StoredWorkstation {
  publicKey: string;
  name: string;
  code: string;
  role: "dev" | null;
  status: WorkstationStatus;
  createdAt: number;
}

export interface StoredPasskey {
  id: string;
  publicKey: Uint8Array<ArrayBuffer>;
  counter: number;
  transports: string[];
}

export interface TerminalRecord {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface PasskeyRecord extends StoredPasskey {
  createdAt: number;
  lastUsedAt: number | null;
}

// An external-content FTS5 index over a table's `text`, kept in step by triggers. Accents are
// folded, so "deploiement" finds "déploiement".
function ftsIndex(table: string): string {
  return `CREATE VIRTUAL TABLE ${table}_fts USING fts5(
     text, content='${table}', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
   );
   CREATE TRIGGER ${table}_fts_insert AFTER INSERT ON ${table} BEGIN
     INSERT INTO ${table}_fts (rowid, text) VALUES (new.id, new.text);
   END;
   CREATE TRIGGER ${table}_fts_delete AFTER DELETE ON ${table} BEGIN
     INSERT INTO ${table}_fts (${table}_fts, rowid, text) VALUES ('delete', old.id, old.text);
   END;`;
}

// Snippets of at most this many tokens around the words that matched.
const SNIPPET_TOKENS = 48;

const MIGRATIONS = [
  `CREATE TABLE passkeys (
     id TEXT PRIMARY KEY,
     public_key BLOB NOT NULL,
     counter INTEGER NOT NULL,
     transports TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );
   CREATE TABLE web_sessions (
     token_hash TEXT PRIMARY KEY,
     expires_at INTEGER NOT NULL
   );`,
  `CREATE TABLE workstations (
     public_key TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     code TEXT NOT NULL,
     role TEXT,
     status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'revoked')),
     created_at INTEGER NOT NULL,
     decided_at INTEGER
   );`,
  `CREATE TABLE sessions (
     session_id TEXT PRIMARY KEY,
     worker TEXT NOT NULL,
     cwd TEXT NOT NULL,
     label TEXT,
     status TEXT NOT NULL,
     cost REAL NOT NULL,
     updated_at INTEGER NOT NULL
   );`,
  "ALTER TABLE sessions ADD COLUMN result TEXT;",
  `CREATE TABLE spend (
     at INTEGER NOT NULL,
     amount REAL NOT NULL
   );
   CREATE INDEX spend_at ON spend (at);`,
  `CREATE TABLE messages (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     at INTEGER NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('user', 'reply', 'notice')),
     channel TEXT,
     text TEXT NOT NULL
   );
   CREATE INDEX messages_at ON messages (at);`,
  `CREATE TABLE results (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     at INTEGER NOT NULL,
     session_id TEXT NOT NULL,
     worker TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('finished', 'interrupted', 'error')),
     text TEXT NOT NULL
   );
   CREATE INDEX results_at ON results (at);
   ${ftsIndex("messages")}
   ${ftsIndex("results")}
   INSERT INTO messages_fts (messages_fts) VALUES ('rebuild');`,
  // A session must name the passkey that opened it, for removing the passkey to end it: the
  // sessions opened before cannot, so they end here and their browsers sign in again.
  `ALTER TABLE passkeys ADD COLUMN last_used_at INTEGER;
   ALTER TABLE web_sessions ADD COLUMN passkey_id TEXT;
   DELETE FROM web_sessions;`,
  `CREATE TABLE discord_threads (
     thread_id TEXT PRIMARY KEY,
     channel_id TEXT NOT NULL,
     session_id TEXT NOT NULL
   );`,
  `CREATE TABLE waiting (
     id TEXT PRIMARY KEY,
     created_at INTEGER NOT NULL,
     workstations TEXT NOT NULL,
     project TEXT,
     cwd TEXT,
     prompt TEXT NOT NULL,
     label TEXT,
     read_only INTEGER NOT NULL,
     conversation TEXT
   );`,
  `ALTER TABLE messages ADD COLUMN rating INTEGER CHECK (rating IN (-1, 1));
   ALTER TABLE messages ADD COLUMN rating_comment TEXT;
   ALTER TABLE messages ADD COLUMN rated_at INTEGER;`,
  `CREATE TABLE terminal_tokens (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     token_hash TEXT NOT NULL UNIQUE,
     created_at INTEGER NOT NULL,
     last_used_at INTEGER,
     passkey_id TEXT NOT NULL
   );`,
  `CREATE TABLE changes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     at INTEGER NOT NULL,
     channel TEXT NOT NULL,
     proposal TEXT NOT NULL,
     summary TEXT NOT NULL,
     diff TEXT NOT NULL,
     change TEXT NOT NULL,
     inverse TEXT
   );`,
];

// The hub's durable state, one SQLite file in its state directory.
export class Store
  implements
    SessionPersistence,
    SpendLedger,
    ConversationHistory,
    ArchiveStore,
    ThreadStore,
    WaitingPersistence,
    ChangeJournal
{
  readonly #db: Database;
  readonly link: LinkStore;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.#db = new Database(path, { create: true, strict: true });
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#migrate();
    this.link = new LinkStore(this.#db);
  }

  load(): SessionRecord[] {
    return this.#db
      .query<
        {
          session_id: string;
          worker: string;
          cwd: string;
          label: string | null;
          status: SessionRecord["status"];
          cost: number;
          result: string | null;
        },
        []
      >(
        "SELECT session_id, worker, cwd, label, status, cost, result FROM sessions ORDER BY updated_at",
      )
      .all()
      .map((row) => ({
        sessionId: row.session_id,
        worker: row.worker,
        cwd: row.cwd,
        label: row.label ?? undefined,
        status: row.status,
        cost: row.cost,
        result: row.result ?? undefined,
      }));
  }

  save(session: SessionRecord): void {
    this.#db
      .query(
        `INSERT INTO sessions (session_id, worker, cwd, label, status, cost, result, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET
           worker = excluded.worker, cwd = excluded.cwd, label = excluded.label,
           status = excluded.status, cost = excluded.cost, result = excluded.result,
           updated_at = excluded.updated_at`,
      )
      .run(
        session.sessionId,
        session.worker,
        session.cwd,
        session.label ?? null,
        session.status,
        session.cost,
        session.result ?? null,
        Date.now(),
      );
  }

  waiting(): WaitingRequest[] {
    return this.#db
      .query<
        {
          id: string;
          created_at: number;
          workstations: string;
          project: string | null;
          cwd: string | null;
          prompt: string;
          label: string | null;
          read_only: number;
          conversation: string | null;
        },
        []
      >(
        "SELECT id, created_at, workstations, project, cwd, prompt, label, read_only, conversation FROM waiting ORDER BY created_at",
      )
      .all()
      .map((row) => ({
        id: row.id,
        createdAt: row.created_at,
        workstations: JSON.parse(row.workstations) as string[],
        project: row.project,
        cwd: row.cwd,
        prompt: row.prompt,
        label: row.label,
        readOnly: row.read_only === 1,
        conversation: row.conversation,
      }));
  }

  addWaiting(request: WaitingRequest): void {
    this.#db
      .query(
        `INSERT INTO waiting (id, created_at, workstations, project, cwd, prompt, label, read_only, conversation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        request.id,
        request.createdAt,
        JSON.stringify(request.workstations),
        request.project,
        request.cwd,
        request.prompt,
        request.label,
        request.readOnly ? 1 : 0,
        request.conversation,
      );
  }

  removeWaiting(id: string): void {
    this.#db.query("DELETE FROM waiting WHERE id = ?").run(id);
  }

  appendChange(record: Omit<ChangeRecord, "id">): number {
    return Number(
      this.#db
        .query(
          "INSERT INTO changes (at, channel, proposal, summary, diff, change, inverse) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          record.at,
          record.channel,
          record.proposal,
          record.summary,
          record.diff,
          JSON.stringify(record.change),
          record.inverse === null ? null : JSON.stringify(record.inverse),
        ).lastInsertRowid,
    );
  }

  lastChange(): ChangeRecord | null {
    const row = this.#db
      .query<
        {
          id: number;
          at: number;
          channel: string;
          proposal: string;
          summary: string;
          diff: string;
          change: string;
          inverse: string | null;
        },
        []
      >("SELECT * FROM changes ORDER BY id DESC LIMIT 1")
      .get();
    if (!row) {
      return null;
    }
    return {
      ...row,
      change: ProposalChange.parse(JSON.parse(row.change)),
      inverse: row.inverse === null ? null : ProposalChange.parse(JSON.parse(row.inverse)),
    };
  }

  addSpend(at: number, amount: number): void {
    this.#db.query("INSERT INTO spend (at, amount) VALUES (?, ?)").run(at, amount);
  }

  spendSince(at: number): Array<{ at: number; amount: number }> {
    return this.#db
      .query<{ at: number; amount: number }, [number]>(
        "SELECT at, amount FROM spend WHERE at >= ? ORDER BY at",
      )
      .all(at);
  }

  append(entry: HistoryEntry): number {
    const { lastInsertRowid } = this.#db
      .query("INSERT INTO messages (at, kind, channel, text) VALUES (?, ?, ?, ?)")
      .run(entry.at, entry.kind, entry.channel, entry.text);
    return Number(lastInsertRowid);
  }

  // The owner's verdict on a reply, or none to withdraw it; false when `id` is not a reply.
  rate(id: number, feedback: Feedback | null, at: number): boolean {
    const rating = feedback === null ? null : feedback.rating === "up" ? 1 : -1;
    const { changes } = this.#db
      .query(
        "UPDATE messages SET rating = ?, rating_comment = ?, rated_at = ? WHERE id = ? AND kind = 'reply'",
      )
      .run(rating, feedback?.comment ?? null, feedback === null ? null : at, id);
    return changes > 0;
  }

  // The verdicts given from `since` (milliseconds since the epoch) on.
  feedbackSince(since: number): { up: number; down: number } {
    const row = this.#db
      .query<{ up: number | null; down: number | null }, [number]>(
        `SELECT SUM(rating = 1) AS up, SUM(rating = -1) AS down FROM messages
         WHERE rated_at >= ?`,
      )
      .get(since);
    return { up: row?.up ?? 0, down: row?.down ?? 0 };
  }

  // The last `limit` entries, oldest first.
  recent(limit: number): HistoryEntry[] {
    return this.#entries(
      `SELECT id, at, kind, channel, text, rating, rating_comment FROM messages
       ORDER BY id DESC LIMIT ?`,
      [limit],
    ).reverse();
  }

  // Entries from `from` (inclusive) to `to` (exclusive), in milliseconds since the epoch, oldest first.
  between(from: number, to: number): HistoryEntry[] {
    return this.#entries(
      `SELECT id, at, kind, channel, text, rating, rating_comment FROM messages
       WHERE at >= ? AND at < ? ORDER BY id`,
      [from, to],
    );
  }

  appendResult(result: ArchivedResult): void {
    this.#db
      .query("INSERT INTO results (at, session_id, worker, kind, text) VALUES (?, ?, ?, ?, ?)")
      .run(result.at, result.sessionId, result.worker, result.kind, result.text);
  }

  // The best matches of the conversation and the results together, by BM25, newest first on a tie.
  search(match: string, limit: number): ArchiveHit[] {
    const snippet = (table: string) => `snippet(${table}_fts, 0, '', '', '…', ${SNIPPET_TOKENS})`;
    const rows = this.#db
      .query<
        {
          source: "message" | "result";
          at: number;
          kind: string;
          channel: string | null;
          session_id: string | null;
          worker: string | null;
          text: string;
        },
        [string, string, number]
      >(
        `SELECT 'message' AS source, m.at, m.kind, m.channel, NULL AS session_id, NULL AS worker,
           ${snippet("messages")} AS text, bm25(messages_fts) AS rank
         FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid
         WHERE messages_fts MATCH ?
         UNION ALL
         SELECT 'result', r.at, r.kind, NULL, r.session_id, r.worker,
           ${snippet("results")}, bm25(results_fts)
         FROM results_fts JOIN results r ON r.id = results_fts.rowid
         WHERE results_fts MATCH ?
         ORDER BY rank, at DESC
         LIMIT ?`,
      )
      .all(match, match, limit);
    return rows.map((row) =>
      row.source === "message"
        ? {
            source: "message",
            at: row.at,
            kind: row.kind as HistoryEntry["kind"],
            channel: row.channel,
            text: row.text,
          }
        : {
            source: "result",
            at: row.at,
            kind: row.kind as ArchivedResult["kind"],
            sessionId: row.session_id ?? "",
            worker: row.worker ?? "",
            text: row.text,
          },
    );
  }

  threads(): ThreadLink[] {
    return this.#db
      .query<{ threadId: string; channelId: string; sessionId: string }, []>(
        "SELECT thread_id AS threadId, channel_id AS channelId, session_id AS sessionId FROM discord_threads",
      )
      .all();
  }

  addThread(link: ThreadLink): void {
    this.#db
      .query(
        "INSERT OR REPLACE INTO discord_threads (thread_id, channel_id, session_id) VALUES (?, ?, ?)",
      )
      .run(link.threadId, link.channelId, link.sessionId);
  }

  removeThread(threadId: string): void {
    this.#db.query("DELETE FROM discord_threads WHERE thread_id = ?").run(threadId);
  }

  purgeBefore(at: number): { messages: number; results: number } {
    return this.#db.transaction(() => ({
      messages: this.#db.query("DELETE FROM messages WHERE at < ?").run(at).changes,
      results: this.#db.query("DELETE FROM results WHERE at < ?").run(at).changes,
    }))();
  }

  #entries(sql: string, params: number[]): HistoryEntry[] {
    return this.#db
      .query<
        Omit<HistoryEntry, "feedback"> & { rating: 1 | -1 | null; rating_comment: string | null },
        number[]
      >(sql)
      .all(...params)
      .map(({ rating, rating_comment, ...entry }) =>
        rating === null
          ? entry
          : {
              ...entry,
              feedback: { rating: rating === 1 ? "up" : "down", comment: rating_comment },
            },
      );
  }

  // A consistent copy of the whole database, in memory: nothing of it touches the disk.
  snapshot(): Uint8Array {
    return this.#db.serialize();
  }

  close(): void {
    this.#db.close();
  }

  #migrate(): void {
    const version =
      this.#db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
    for (let next = version; next < MIGRATIONS.length; next++) {
      this.#db.transaction(() => {
        this.#db.run(MIGRATIONS[next] ?? "");
        this.#db.run(`PRAGMA user_version = ${next + 1}`);
      })();
    }
  }

  passkeys(): PasskeyRecord[] {
    return this.#db
      .query<
        {
          id: string;
          public_key: Uint8Array;
          counter: number;
          transports: string;
          created_at: number;
          last_used_at: number | null;
        },
        []
      >(
        "SELECT id, public_key, counter, transports, created_at, last_used_at FROM passkeys ORDER BY created_at, rowid",
      )
      .all()
      .map((row) => ({
        id: row.id,
        publicKey: new Uint8Array(row.public_key),
        counter: row.counter,
        transports: JSON.parse(row.transports) as string[],
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
      }));
  }

  addPasskey(passkey: StoredPasskey, at = Date.now()): void {
    this.#db
      .query(
        "INSERT INTO passkeys (id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(passkey.id, passkey.publicKey, passkey.counter, JSON.stringify(passkey.transports), at);
  }

  passkeyUsed(id: string, counter: number, at: number): void {
    this.#db
      .query("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?")
      .run(counter, at, id);
  }

  // Removes the passkey and the web sessions it opened, unless it is the last one left.
  removePasskey(id: string): "removed" | "last" | "unknown" {
    return this.#db.transaction(() => {
      const ids = this.#db.query<{ id: string }, []>("SELECT id FROM passkeys").all();
      if (!ids.some((row) => row.id === id)) {
        return "unknown" as const;
      }
      if (ids.length === 1) {
        return "last" as const;
      }
      this.#db.query("DELETE FROM web_sessions WHERE passkey_id = ?").run(id);
      this.#db.query("DELETE FROM terminal_tokens WHERE passkey_id = ?").run(id);
      this.#db.query("DELETE FROM passkeys WHERE id = ?").run(id);
      return "removed" as const;
    })();
  }

  addWebSession(tokenHash: string, expiresAt: number, passkeyId: string): void {
    this.#db.query("DELETE FROM web_sessions WHERE expires_at <= ?").run(Date.now());
    this.#db
      .query("INSERT INTO web_sessions (token_hash, expires_at, passkey_id) VALUES (?, ?, ?)")
      .run(tokenHash, expiresAt, passkeyId);
  }

  // The passkey that opened a valid session, or undefined when it is unknown or expired.
  webSession(tokenHash: string): { passkeyId: string } | undefined {
    const row = this.#db
      .query<{ expires_at: number; passkey_id: string }, [string]>(
        "SELECT expires_at, passkey_id FROM web_sessions WHERE token_hash = ?",
      )
      .get(tokenHash);
    return row !== null && row.expires_at > Date.now() ? { passkeyId: row.passkey_id } : undefined;
  }

  removeWebSession(tokenHash: string): void {
    this.#db.query("DELETE FROM web_sessions WHERE token_hash = ?").run(tokenHash);
  }

  removeWebSessions(): void {
    this.#db.run("DELETE FROM web_sessions");
  }

  terminals(): TerminalRecord[] {
    return this.#db
      .query<{ id: string; name: string; created_at: number; last_used_at: number | null }, []>(
        "SELECT id, name, created_at, last_used_at FROM terminal_tokens ORDER BY created_at, rowid",
      )
      .all()
      .map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
      }));
  }

  addTerminal(terminal: {
    id: string;
    name: string;
    tokenHash: string;
    createdAt: number;
    passkeyId: string;
  }): void {
    this.#db
      .query(
        "INSERT INTO terminal_tokens (id, name, token_hash, created_at, passkey_id) VALUES (?, ?, ?, ?, ?)",
      )
      .run(terminal.id, terminal.name, terminal.tokenHash, terminal.createdAt, terminal.passkeyId);
  }

  removeTerminals(): void {
    this.#db.run("DELETE FROM terminal_tokens");
  }

  // The terminal a token hash belongs to, marked used at `at`.
  useTerminal(tokenHash: string, at: number): TerminalRecord | null {
    const row = this.#db
      .query<{ id: string; name: string; created_at: number }, [number, string]>(
        "UPDATE terminal_tokens SET last_used_at = ? WHERE token_hash = ? RETURNING id, name, created_at",
      )
      .get(at, tokenHash);
    return row === null
      ? null
      : { id: row.id, name: row.name, createdAt: row.created_at, lastUsedAt: at };
  }

  removeTerminal(id: string): boolean {
    return this.#db.query("DELETE FROM terminal_tokens WHERE id = ?").run(id).changes > 0;
  }

  workstations(): StoredWorkstation[] {
    return this.#db
      .query<
        {
          public_key: string;
          name: string;
          code: string;
          role: "dev" | null;
          status: WorkstationStatus;
          created_at: number;
        },
        []
      >(
        "SELECT public_key, name, code, role, status, created_at FROM workstations ORDER BY created_at",
      )
      .all()
      .map((row) => ({
        publicKey: row.public_key,
        name: row.name,
        code: row.code,
        role: row.role,
        status: row.status,
        createdAt: row.created_at,
      }));
  }

  workstation(publicKey: string): StoredWorkstation | null {
    return this.workstations().find((w) => w.publicKey === publicKey) ?? null;
  }

  addPendingWorkstation(workstation: { publicKey: string; name: string; code: string }): void {
    this.#db
      .query(
        "INSERT INTO workstations (public_key, name, code, status, created_at) VALUES (?, ?, ?, 'pending', ?)",
      )
      .run(workstation.publicKey, workstation.name, workstation.code, Date.now());
  }

  decideWorkstation(publicKey: string, status: WorkstationStatus, role: "dev" | null): void {
    this.#db
      .query("UPDATE workstations SET status = ?, role = ?, decided_at = ? WHERE public_key = ?")
      .run(status, role, Date.now(), publicKey);
  }

  removeWorkstation(publicKey: string): void {
    this.#db.query("DELETE FROM workstations WHERE public_key = ?").run(publicKey);
  }
}
