import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "./log.ts";

export interface MatrixEvent {
  type: string;
  sender: string;
  event_id?: string;
  state_key?: string;
  content: Record<string, unknown>;
}

export interface JoinedRoom {
  timeline?: { events?: MatrixEvent[]; limited?: boolean; prev_batch?: string };
}

interface InvitedRoom {
  invite_state?: { events?: MatrixEvent[] };
}

export interface SyncResponse {
  next_batch: string;
  rooms?: {
    join?: Record<string, JoinedRoom>;
    invite?: Record<string, InvitedRoom>;
    leave?: Record<string, unknown>;
  };
}

export interface SpaceRoom {
  room_id: string;
  room_type?: string;
}

export interface ChatApi {
  joinRoom(roomId: string): Promise<void>;
  sendText(roomId: string, body: string, html?: string): Promise<string>;
  sendEvent(
    roomId: string,
    type: string,
    content: Record<string, unknown>,
  ): Promise<string>;
  editText(
    roomId: string,
    eventId: string,
    body: string,
    html?: string,
  ): Promise<void>;
  setTyping(roomId: string, typing: boolean): Promise<void>;
  downloadMedia(mxcUrl: string, maxBytes: number): Promise<Uint8Array>;
  getSpaceHierarchy(spaceId: string): Promise<SpaceRoom[]>;
  getRoomState(roomId: string): Promise<MatrixEvent[]>;
  getJoinedRooms(): Promise<string[]>;
  getEvent(roomId: string, eventId: string): Promise<MatrixEvent>;
  getEventsBetween(
    roomId: string,
    from: string,
    to: string,
  ): Promise<MatrixEvent[]>;
  createRoom(options: CreateRoomOptions): Promise<string>;
  setRoomState(
    roomId: string,
    type: string,
    stateKey: string,
    content: Record<string, unknown>,
  ): Promise<void>;
}

export interface CreateRoomOptions {
  name: string;
  topic: string;
  invite: string[];
  initialState: MatrixEvent[];
}

export class MediaTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`the media is larger than ${maxBytes} bytes`);
    this.name = "MediaTooLargeError";
  }
}

const TYPING_TIMEOUT_MS = 30_000;

// Synapse rate-limits each user and says how long to wait (`retry_after_ms`).
const MAX_ATTEMPTS = 5;
const DEFAULT_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

// An initial sync with the full timeline replays the backlog of every room;
// the bot only answers what arrives after it starts.
const INITIAL_SYNC_FILTER = JSON.stringify({
  room: { timeline: { limit: 0 } },
});

// Synapse sends 10 events per room by default; the bot fetches what is past
// that with `getEventsBetween`, which more events per sync makes rare.
const SYNC_FILTER = JSON.stringify({
  room: { timeline: { limit: 100 } },
});
const MESSAGES_PAGE_SIZE = 100;

export function textContent(
  body: string,
  html?: string,
): Record<string, unknown> {
  return html
    ? {
        msgtype: "m.text",
        body,
        format: "org.matrix.custom.html",
        formatted_body: html,
      }
    : { msgtype: "m.text", body };
}

export class MatrixClient implements ChatApi {
  private accessToken?: string;
  private userId?: string;
  private readonly baseUrl: string;
  private readonly log: Logger;

  constructor(baseUrl: string, log: Logger) {
    this.baseUrl = baseUrl;
    this.log = log;
  }

  async login(user: string, password: string): Promise<void> {
    const response = await this.request<{
      access_token: string;
      user_id: string;
    }>("POST", "/login", {
      type: "m.login.password",
      identifier: { type: "m.id.user", user },
      password,
      initial_device_display_name: "pi-bot",
    });
    this.accessToken = response.access_token;
    this.userId = response.user_id;
    this.log.info({ userId: this.userId }, "logged in to the homeserver");
  }

  async logout(): Promise<void> {
    await this.request("POST", "/logout", {});
    this.accessToken = undefined;
  }

  async sync(
    since: string | undefined,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<SyncResponse> {
    const query = new URLSearchParams({ timeout: String(timeoutMs) });
    if (since) {
      query.set("since", since);
      query.set("filter", SYNC_FILTER);
    } else {
      query.set("filter", INITIAL_SYNC_FILTER);
    }
    return this.request("GET", `/sync?${query}`, undefined, signal);
  }

  async joinRoom(roomId: string): Promise<void> {
    await this.request("POST", `/join/${encodeURIComponent(roomId)}`, {});
  }

  async getRoomState(roomId: string): Promise<MatrixEvent[]> {
    return this.request("GET", `/rooms/${encodeURIComponent(roomId)}/state`);
  }

  async getJoinedRooms(): Promise<string[]> {
    const response = await this.request<{ joined_rooms: string[] }>(
      "GET",
      "/joined_rooms",
    );
    return response.joined_rooms;
  }

  async getEvent(roomId: string, eventId: string): Promise<MatrixEvent> {
    return this.request(
      "GET",
      `/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(eventId)}`,
    );
  }

  // The events after the `to` token and before the `from` one, oldest first.
  async getEventsBetween(
    roomId: string,
    from: string,
    to: string,
  ): Promise<MatrixEvent[]> {
    const events: MatrixEvent[] = [];
    let cursor: string | undefined = from;
    while (cursor) {
      const query = new URLSearchParams({
        dir: "b",
        from: cursor,
        to,
        limit: String(MESSAGES_PAGE_SIZE),
      });
      const page: { chunk?: MatrixEvent[]; end?: string } = await this.request(
        "GET",
        `/rooms/${encodeURIComponent(roomId)}/messages?${query}`,
      );
      const chunk = page.chunk ?? [];
      events.push(...chunk);
      cursor = chunk.length > 0 ? page.end : undefined;
    }
    return events.reverse();
  }

  async createRoom(options: CreateRoomOptions): Promise<string> {
    const response = await this.request<{ room_id: string }>(
      "POST",
      "/createRoom",
      {
        name: options.name,
        topic: options.topic,
        invite: options.invite,
        preset: "private_chat",
        initial_state: options.initialState.map(
          ({ type, state_key, content }) => ({ type, state_key, content }),
        ),
      },
    );
    return response.room_id;
  }

  async setRoomState(
    roomId: string,
    type: string,
    stateKey: string,
    content: Record<string, unknown>,
  ): Promise<void> {
    await this.request(
      "PUT",
      `/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(type)}/${encodeURIComponent(stateKey)}`,
      content,
    );
  }

  async resolveAlias(alias: string): Promise<string> {
    const response = await this.request<{ room_id: string }>(
      "GET",
      `/directory/room/${encodeURIComponent(alias)}`,
    );
    return response.room_id;
  }

  async getSpaceHierarchy(spaceId: string): Promise<SpaceRoom[]> {
    const rooms: SpaceRoom[] = [];
    let from: string | undefined;
    do {
      const query = new URLSearchParams({ limit: "50" });
      if (from) {
        query.set("from", from);
      }
      const page = await this.request<{
        rooms: SpaceRoom[];
        next_batch?: string;
      }>(
        "GET",
        `/rooms/${encodeURIComponent(spaceId)}/hierarchy?${query}`,
        undefined,
        undefined,
        "v1",
      );
      rooms.push(...page.rooms);
      from = page.next_batch;
    } while (from);
    return rooms;
  }

  async sendText(roomId: string, body: string, html?: string): Promise<string> {
    return this.sendEvent(roomId, "m.room.message", textContent(body, html));
  }

  async editText(
    roomId: string,
    eventId: string,
    body: string,
    html?: string,
  ): Promise<void> {
    await this.sendEvent(roomId, "m.room.message", {
      ...textContent(`* ${body}`, html && `* ${html}`),
      "m.new_content": textContent(body, html),
      "m.relates_to": { rel_type: "m.replace", event_id: eventId },
    });
  }

  async sendEvent(
    roomId: string,
    type: string,
    content: Record<string, unknown>,
  ): Promise<string> {
    const path = `/rooms/${encodeURIComponent(roomId)}/send/${encodeURIComponent(type)}/${randomUUID()}`;
    const response = await this.request<{ event_id: string }>(
      "PUT",
      path,
      content,
    );
    return response.event_id;
  }

  async setTyping(roomId: string, typing: boolean): Promise<void> {
    const path = `/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(this.requireUserId())}`;
    await this.request("PUT", path, { typing, timeout: TYPING_TIMEOUT_MS });
  }

  // Stops reading past `maxBytes`, whatever the server declares.
  async downloadMedia(mxcUrl: string, maxBytes: number): Promise<Uint8Array> {
    const match = /^mxc:\/\/([^/]+)\/([^/?#]+)$/.exec(mxcUrl);
    if (!match) {
      throw new Error(`not an mxc:// URL: ${mxcUrl}`);
    }
    const [, server, mediaId] = match;
    this.log.debug({ server, mediaId }, "downloading media");
    const response = await fetch(
      `${this.baseUrl}/_matrix/client/v1/media/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`,
      { headers: this.authHeaders() },
    );
    if (!response.ok) {
      throw new Error(`media download failed with ${response.status}`);
    }
    const declared = response.headers.get("content-length");
    if (declared !== null && Number(declared) > maxBytes) {
      await response.body?.cancel();
      throw new MediaTooLargeError(maxBytes);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of response.body ?? []) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        throw new MediaTooLargeError(maxBytes);
      }
      chunks.push(chunk);
    }
    return new Uint8Array(Buffer.concat(chunks));
  }

  private authHeaders(): Record<string, string> {
    return this.accessToken
      ? { authorization: `Bearer ${this.accessToken}` }
      : {};
  }

  private requireUserId(): string {
    if (!this.userId) {
      throw new Error("not logged in");
    }
    return this.userId;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    version: "v1" | "v3" = "v3",
  ): Promise<T> {
    const endpoint = path.split("?")[0];
    this.log.debug({ method, endpoint }, "matrix request");
    const headers = {
      "content-type": "application/json",
      ...this.authHeaders(),
    };
    let response: Response;
    let payload: T & {
      errcode?: string;
      error?: string;
      retry_after_ms?: number;
    };
    for (let attempt = 1; ; attempt++) {
      response = await fetch(
        `${this.baseUrl}/_matrix/client/${version}${path}`,
        {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal,
        },
      );
      payload = (await response.json().catch(() => ({}))) as typeof payload;
      if (response.status !== 429 || attempt >= MAX_ATTEMPTS) {
        break;
      }
      const waitMs = Math.min(
        payload.retry_after_ms ?? DEFAULT_RETRY_MS,
        MAX_RETRY_MS,
      );
      this.log.debug(
        { method, endpoint, attempt, waitMs },
        "rate limited, retrying",
      );
      await sleep(waitMs, undefined, { signal });
    }
    if (!response.ok) {
      this.log.debug(
        { method, endpoint, status: response.status, errcode: payload.errcode },
        "matrix request failed",
      );
      throw new Error(
        `${method} ${endpoint} failed with ${response.status}: ${payload.errcode ?? "unknown"} ${payload.error ?? ""}`.trim(),
      );
    }
    return payload;
  }
}
