import { log } from "./log.ts";
import { escapeMarkup, fit, untrusted } from "./untrusted.ts";

export type ResultKind = "finished" | "interrupted" | "error";

export interface ArchivedResult {
  at: number;
  sessionId: string;
  worker: string;
  kind: ResultKind;
  text: string;
}

export type ArchiveHit =
  | {
      source: "message";
      at: number;
      kind: "user" | "reply" | "notice";
      channel: string | null;
      text: string;
    }
  | {
      source: "result";
      at: number;
      kind: ResultKind;
      sessionId: string;
      worker: string;
      text: string;
    };

// The full-text index over the conversation and the sessions' results. `match` is an FTS5 query.
export interface ArchiveStore {
  appendResult(result: ArchivedResult): void;
  search(match: string, limit: number): ArchiveHit[];
  purgeBefore(at: number): { messages: number; results: number };
}

export const DEFAULT_RETENTION_DAYS = 90;
export const SEARCH_LIMIT = 10;
export const MAX_SEARCH_LIMIT = 20;
// Counted on the escaped text the LLM reads, like the notes of a turn's prompt.
export const HIT_ROOM = 800;
export const SEARCH_ROOM = 6000;
const MAX_TERMS = 16;
const DAY_MS = 86_400_000;

// Every word quoted, so no character of the query is FTS5 syntax: all the words must match.
export function matchExpression(query: string): string | null {
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])].slice(
    0,
    MAX_TERMS,
  );
  return terms.length === 0 ? null : terms.map((term) => `"${term}"`).join(" ");
}

function when(at: number): string {
  return `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const RESULT_NAMES: Record<ResultKind, string> = {
  finished: "result",
  interrupted: "interruption",
  error: "error",
};

// The owner's own messages read as written; everything the hub or a session wrote is untrusted.
export function formatHit(hit: ArchiveHit): string {
  const cut = (text: string, room: number) => fit(text, room, "…");
  if (hit.source === "message" && hit.kind === "user") {
    const head = `- ${when(hit.at)}, the user${hit.channel === null ? "" : ` on ${hit.channel}`}: `;
    return `${head}${escapeMarkup(cut(hit.text, HIT_ROOM - head.length))}`;
  }
  const source =
    hit.source === "result"
      ? `session ${hit.sessionId} ${RESULT_NAMES[hit.kind]} on ${hit.worker}, ${when(hit.at)}`
      : `hub ${hit.kind}${hit.channel === null ? "" : ` on ${hit.channel}`}, ${when(hit.at)}`;
  const envelope = untrusted(source, "").length;
  return untrusted(source, cut(hit.text, HIT_ROOM - envelope));
}

export class Archive {
  readonly #store: ArchiveStore;
  readonly #now: () => number;
  #retentionDays: number;

  constructor(store: ArchiveStore, options: { retentionDays?: number; now?: () => number } = {}) {
    this.#store = store;
    this.#now = options.now ?? Date.now;
    this.#retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
  }

  get retentionDays(): number {
    return this.#retentionDays;
  }

  configure(retentionDays: number): void {
    this.#retentionDays = retentionDays;
  }

  recordResult(result: Omit<ArchivedResult, "at">): void {
    this.#store.appendResult({ at: this.#now(), ...result });
  }

  // Drops the messages and results older than the retention, with their index entries.
  purge(): void {
    const before = this.#now() - this.#retentionDays * DAY_MS;
    const removed = this.#store.purgeBefore(before);
    if (removed.messages + removed.results > 0) {
      log.info("archive.purged", { ...removed, retentionDays: this.#retentionDays });
    }
  }

  // What the search tool returns: the best matches, each cut, within a total room.
  search(query: string, limit = SEARCH_LIMIT): string {
    const match = matchExpression(query);
    if (match === null) {
      return "Refused: give at least one word to search for.";
    }
    const wanted = Math.min(Math.max(Math.trunc(limit), 1), MAX_SEARCH_LIMIT);
    const hits = this.#store.search(match, wanted);
    const kept = `The archive keeps the last ${this.#retentionDays} days.`;
    if (hits.length === 0) {
      return `No match. ${kept}`;
    }
    const lines: string[] = [];
    let room = SEARCH_ROOM;
    for (const hit of hits) {
      const line = formatHit(hit);
      if (line.length > room) {
        break;
      }
      lines.push(line);
      room -= line.length;
    }
    const hidden = hits.length - lines.length;
    const more = hidden > 0 ? ` ${hidden} more not shown: search with more words.` : "";
    return [`${lines.length} best matches, most relevant first. ${kept}${more}`, ...lines].join(
      "\n",
    );
  }
}
