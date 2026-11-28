import {
  ACTIVITY_KEPT_EVENTS,
  type ClientActivity,
  type ClientTurn,
  type Delivery,
  emptyActivity,
  mergeEvents,
  type SessionTurn,
  type TurnFrom,
  type WorkerEvent,
} from "@pi-lot/protocol";

// What each session has been doing lately, in memory: its last events, its changed files, its
// context use and its turn. Session output, for the browsers following it and never the LLM.
export class ActivityLog {
  #sessions = new Map<string, ClientActivity>();
  // The mark of a session's next turn: the message that will start it came from there.
  #nextFrom = new Map<string, TurnFrom>();

  snapshot(sessionId: string): ClientActivity {
    return this.#sessions.get(sessionId) ?? emptyActivity(sessionId);
  }

  // Returns the update to relay: the batch as received, with the latest of everything else.
  apply(body: WorkerEvent<"session.activity">["body"]): ClientActivity {
    const held = this.snapshot(body.sessionId);
    const { events, overflow } = mergeEvents(held.events, body.events, ACTIVITY_KEPT_EVENTS);
    const next: ClientActivity = {
      sessionId: body.sessionId,
      events,
      earlier: held.earlier + overflow + body.dropped,
      changes: body.changes ?? held.changes,
      context: body.context ?? held.context,
      turn: body.turn ? this.#turn(body.sessionId, held.turn, body.turn) : held.turn,
    };
    this.#sessions.set(body.sessionId, next);
    return { ...next, events: body.events };
  }

  // Marks the turn a message joins: the running one when it steers it, else the next one to
  // start. A turn stays marked. Returns whether the current turn changed.
  mark(sessionId: string, from: TurnFrom, delivery: Delivery | undefined): boolean {
    const held = this.snapshot(sessionId);
    const turn = held.turn;
    if (turn === null || turn.endedAt !== null || delivery === "followUp") {
      this.#nextFrom.set(sessionId, from);
      return false;
    }
    if (turn.from === from) {
      return false;
    }
    this.#sessions.set(sessionId, { ...held, turn: { ...turn, from } });
    return true;
  }

  #turn(sessionId: string, held: ClientTurn | null, turn: SessionTurn): ClientTurn {
    if (held !== null && held.startedAt === turn.startedAt) {
      return { ...turn, from: held.from };
    }
    const from = this.#nextFrom.get(sessionId) ?? null;
    this.#nextFrom.delete(sessionId);
    return { ...turn, from };
  }
}
