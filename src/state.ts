import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Logger } from "./log.ts";

export interface RunRecord {
  statusEventId?: string;
  statusBody?: string;
  pollEventId?: string;
}

// The first prompt of a channel the lobby opened, until its run starts.
export interface Brief {
  text: string;
  sender: string;
}

interface RoomState {
  pending: string[];
  done: string[];
  run?: RunRecord;
  brief?: Brief;
}

interface StateData {
  syncToken?: string;
  rooms: Record<string, RoomState>;
}

// Enough to recognise the events of a sync replayed after a crash.
const DONE_LIMIT = 100;

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseRun(value: unknown): RunRecord | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const run = value as Record<string, unknown>;
  return {
    statusEventId: optionalString(run.statusEventId),
    statusBody: optionalString(run.statusBody),
    pollEventId: optionalString(run.pollEventId),
  };
}

function parseBrief(value: unknown): Brief | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const brief = value as Record<string, unknown>;
  if (typeof brief.text !== "string" || typeof brief.sender !== "string") {
    return undefined;
  }
  return { text: brief.text, sender: brief.sender };
}

export function parseState(text: string): StateData {
  const raw = JSON.parse(text) as Record<string, unknown>;
  const rooms: Record<string, RoomState> = {};
  const rawRooms =
    typeof raw.rooms === "object" && raw.rooms !== null
      ? (raw.rooms as Record<string, Record<string, unknown>>)
      : {};
  for (const [roomId, room] of Object.entries(rawRooms)) {
    rooms[roomId] = {
      pending: isStringArray(room?.pending) ? room.pending : [],
      done: isStringArray(room?.done) ? room.done : [],
      run: parseRun(room?.run),
      brief: parseBrief(room?.brief),
    };
  }
  return { syncToken: optionalString(raw.syncToken), rooms };
}

// What the bot must remember across restarts, in one file so that the sync
// token and the messages it has taken in are always written together.
export class BotState {
  private readonly file?: string;
  private readonly log?: Logger;
  private readonly data: StateData;
  private dirty = false;
  private writing: Promise<void> = Promise.resolve();

  private constructor(data: StateData, file?: string, log?: Logger) {
    this.data = data;
    this.file = file;
    this.log = log;
  }

  static inMemory(): BotState {
    return new BotState({ rooms: {} });
  }

  // A missing file is a first start; an unreadable one starts afresh too,
  // since everything in it can be rebuilt or dropped.
  static async load(file: string, log: Logger): Promise<BotState> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      return new BotState({ rooms: {} }, file, log);
    }
    try {
      return new BotState(parseState(text), file, log);
    } catch (error) {
      log.warn({ file, err: error }, "unreadable bot state, starting afresh");
      return new BotState({ rooms: {} }, file, log);
    }
  }

  get syncToken(): string | undefined {
    return this.data.syncToken;
  }

  setSyncToken(token: string): void {
    this.data.syncToken = token;
    this.changed();
  }

  isKnown(roomId: string, eventId: string): boolean {
    const room = this.data.rooms[roomId];
    return Boolean(
      room && (room.pending.includes(eventId) || room.done.includes(eventId)),
    );
  }

  addPending(roomId: string, eventId: string): void {
    const room = this.room(roomId);
    if (!room.pending.includes(eventId)) {
      room.pending.push(eventId);
      this.changed();
    }
  }

  complete(roomId: string, eventIds: readonly string[]): void {
    if (eventIds.length === 0) {
      return;
    }
    const room = this.room(roomId);
    room.pending = room.pending.filter((id) => !eventIds.includes(id));
    room.done = [...room.done, ...eventIds].slice(-DONE_LIMIT);
    this.changed();
  }

  pending(): [string, string[]][] {
    return Object.entries(this.data.rooms)
      .filter(([, room]) => room.pending.length > 0)
      .map(([roomId, room]) => [roomId, [...room.pending]]);
  }

  startRun(roomId: string): void {
    this.room(roomId).run = {};
    this.changed();
  }

  updateRun(roomId: string, update: Partial<RunRecord>): void {
    const run = this.data.rooms[roomId]?.run;
    if (run) {
      Object.assign(run, update);
      this.changed();
    }
  }

  endRun(roomId: string): void {
    const room = this.data.rooms[roomId];
    if (room?.run) {
      room.run = undefined;
      this.changed();
    }
  }

  runs(): [string, RunRecord][] {
    return Object.entries(this.data.rooms).flatMap(([roomId, room]) =>
      room.run ? [[roomId, { ...room.run }] as [string, RunRecord]] : [],
    );
  }

  setBrief(roomId: string, brief: Brief): void {
    this.room(roomId).brief = { ...brief };
    this.changed();
  }

  brief(roomId: string): Brief | undefined {
    const brief = this.data.rooms[roomId]?.brief;
    return brief && { ...brief };
  }

  clearBrief(roomId: string): void {
    const room = this.data.rooms[roomId];
    if (room?.brief) {
      room.brief = undefined;
      this.changed();
    }
  }

  briefs(): string[] {
    return Object.entries(this.data.rooms)
      .filter(([, room]) => room.brief)
      .map(([roomId]) => roomId);
  }

  // Writes are serialised, and each one writes the latest state. A failed
  // write must not fail every later one: the next flush tries again.
  flush(): Promise<void> {
    this.writing = this.writing.catch(() => undefined).then(() => this.write());
    return this.writing;
  }

  private changed(): void {
    if (!this.file || this.dirty) {
      return;
    }
    this.dirty = true;
    setImmediate(() => {
      this.flush().catch((error: unknown) => {
        this.log?.warn({ err: error }, "cannot write the bot state");
      });
    });
  }

  private async write(): Promise<void> {
    if (!this.file || !this.dirty) {
      return;
    }
    this.dirty = false;
    const temporary = `${this.file}.tmp`;
    try {
      await mkdir(dirname(this.file), { recursive: true });
      await writeFile(temporary, `${JSON.stringify(this.data)}\n`);
      await rename(temporary, this.file);
    } catch (error) {
      this.dirty = true;
      throw error;
    }
  }

  private room(roomId: string): RoomState {
    this.data.rooms[roomId] ??= { pending: [], done: [] };
    return this.data.rooms[roomId];
  }
}
