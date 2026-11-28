import {
  ACTIVITY_KEPT_EVENTS,
  type ClientActivity,
  emptyActivity,
  mergeEvents,
  type WorkerEvent,
} from "@pi-lot/protocol";

// What each session has been doing lately, in memory: its last events, its changed files, its
// context use and its turn. Session output, for the browsers following it and never the LLM.
export class ActivityLog {
  #sessions = new Map<string, ClientActivity>();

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
      turn: body.turn ?? held.turn,
    };
    this.#sessions.set(body.sessionId, next);
    return { ...next, events: body.events };
  }
}
