import type { Database } from "bun:sqlite";
import { PROTOCOL_VERSION } from "./envelope.ts";

// Messages that set up or acknowledge a connection: never queued, never resent.
export const CONTROL_TYPES: ReadonlySet<string> = new Set([
  "hub.challenge",
  "hub.pending",
  "hub.welcome",
  "worker.hello",
  "link.ack",
  "link.status",
]);

export const DEFAULT_QUEUE_LIMIT = 1000;

export type QueueLevel = "ok" | "high" | "full";

export interface QueueChange {
  peer: string;
  level: QueueLevel;
  size: number;
  limit: number;
}

// A queue turns "high" at 80% of its limit and "full" at the limit; it is "ok" again only at
// 50% or less, so a queue hovering near a threshold raises one alert, not one per message.
const HIGH_RATIO = 0.8;
const RECOVERED_RATIO = 0.5;

// Where a queue stands after a change. A refused message counts as full whatever the size.
export function queueLevel(
  previous: QueueLevel,
  size: number,
  limit: number,
  refused = false,
): QueueLevel {
  if (refused || size >= limit) {
    return "full";
  }
  if (previous === "ok") {
    return size >= Math.ceil(limit * HIGH_RATIO) ? "high" : "ok";
  }
  if (size <= Math.floor(limit * RECOVERED_RATIO)) {
    return "ok";
  }
  return previous;
}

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
  readonly #observe: (size: number, refused: boolean) => void;

  constructor(
    db: Database,
    peer: string,
    limit: number,
    observe: (size: number, refused: boolean) => void = () => {},
  ) {
    this.#db = db;
    this.#peer = peer;
    this.#limit = limit;
    this.#observe = observe;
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
    const result = this.#insert(type, body);
    this.#observe(this.size(), !result.ok);
    return result;
  }

  #insert(type: string, body: unknown): Enqueued {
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
    this.#observe(this.size(), false);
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
    this.#observe(0, false);
  }
}

export class LinkStore {
  readonly #db: Database;
  readonly #limit: number;
  readonly #levels = new Map<string, QueueLevel>();
  // Called once each time a queue changes level, never for a message that keeps it where it is.
  onQueueChange: ((change: QueueChange) => void) | null = null;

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
    return new DurableQueue(this.#db, peer, this.#limit, (size, refused) =>
      this.#observe(peer, size, refused),
    );
  }

  #observe(peer: string, size: number, refused: boolean): void {
    const previous = this.#levels.get(peer) ?? "ok";
    const level = queueLevel(previous, size, this.#limit, refused);
    if (level === previous) {
      return;
    }
    this.#levels.set(peer, level);
    this.onQueueChange?.({ peer, level, size, limit: this.#limit });
  }
}
