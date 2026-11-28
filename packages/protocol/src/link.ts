import type { Database } from "bun:sqlite";
import { PROTOCOL_VERSION } from "./envelope.ts";

// Messages that set up or acknowledge a connection: never queued, never resent.
export const CONTROL_TYPES: ReadonlySet<string> = new Set([
  "hub.challenge",
  "hub.pending",
  "hub.welcome",
  "worker.hello",
  "link.ack",
]);

export const DEFAULT_QUEUE_LIMIT = 1000;

export function encodeEnvelope(type: string, body: unknown, seq = 0, id = crypto.randomUUID()) {
  return JSON.stringify({ v: PROTOCOL_VERSION, id, seq, type, body });
}

export type Enqueued = { ok: true; seq: number; envelope: string } | { ok: false };

// One direction of one link, kept in SQLite: what this side sent and the peer has not
// acknowledged, and the last sequence number this side received from the peer.
export class DurableQueue {
  readonly #db: Database;
  readonly #peer: string;
  readonly #limit: number;

  constructor(db: Database, peer: string, limit: number) {
    this.#db = db;
    this.#peer = peer;
    this.#limit = limit;
    db.query(
      "INSERT OR IGNORE INTO link_state (peer, next_seq, last_received) VALUES (?, 1, 0)",
    ).run(peer);
  }

  get peer(): string {
    return this.#peer;
  }

  size(): number {
    return (
      this.#db
        .query<{ n: number }, [string]>("SELECT count(*) AS n FROM link_outbox WHERE peer = ?")
        .get(this.#peer)?.n ?? 0
    );
  }

  enqueue(type: string, body: unknown): Enqueued {
    return this.#db.transaction((): Enqueued => {
      if (this.size() >= this.#limit) {
        return { ok: false };
      }
      const seq =
        this.#db
          .query<{ next_seq: number }, [string]>("SELECT next_seq FROM link_state WHERE peer = ?")
          .get(this.#peer)?.next_seq ?? 1;
      const envelope = encodeEnvelope(type, body, seq);
      this.#db
        .query("INSERT INTO link_outbox (peer, seq, envelope) VALUES (?, ?, ?)")
        .run(this.#peer, seq, envelope);
      this.#db.query("UPDATE link_state SET next_seq = ? WHERE peer = ?").run(seq + 1, this.#peer);
      return { ok: true, seq, envelope };
    })();
  }

  ack(seq: number): void {
    this.#db.query("DELETE FROM link_outbox WHERE peer = ? AND seq <= ?").run(this.#peer, seq);
  }

  unacknowledged(): string[] {
    return this.#db
      .query<{ envelope: string }, [string]>(
        "SELECT envelope FROM link_outbox WHERE peer = ? ORDER BY seq",
      )
      .all(this.#peer)
      .map((row) => row.envelope);
  }

  lastReceived(): number {
    return (
      this.#db
        .query<{ last_received: number }, [string]>(
          "SELECT last_received FROM link_state WHERE peer = ?",
        )
        .get(this.#peer)?.last_received ?? 0
    );
  }

  isNew(seq: number): boolean {
    return seq > this.lastReceived();
  }

  markReceived(seq: number): void {
    this.#db
      .query("UPDATE link_state SET last_received = max(last_received, ?) WHERE peer = ?")
      .run(seq, this.#peer);
  }

  forget(): void {
    this.#db.query("DELETE FROM link_outbox WHERE peer = ?").run(this.#peer);
    this.#db.query("DELETE FROM link_state WHERE peer = ?").run(this.#peer);
  }
}

export class LinkStore {
  readonly #db: Database;
  readonly #limit: number;

  constructor(db: Database, limit = DEFAULT_QUEUE_LIMIT) {
    this.#db = db;
    this.#limit = limit;
    db.run(`CREATE TABLE IF NOT EXISTS link_outbox (
      peer TEXT NOT NULL,
      seq INTEGER NOT NULL,
      envelope TEXT NOT NULL,
      PRIMARY KEY (peer, seq)
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS link_state (
      peer TEXT PRIMARY KEY,
      next_seq INTEGER NOT NULL,
      last_received INTEGER NOT NULL
    )`);
  }

  queue(peer: string): DurableQueue {
    return new DurableQueue(this.#db, peer, this.#limit);
  }
}
