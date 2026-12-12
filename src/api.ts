// The local HTTP API through which a client outside Matrix, such as a voice
// worker, drives the bot's runner. Every route takes the bearer token.
import { createHash, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { type Bot, type Conversation, NoLobbyError } from "./bot.ts";
import type { Logger } from "./log.ts";
import type { RunnerEvent } from "./runner.ts";

export interface ApiOptions {
  token: string;
  owner: string;
  bot: Bot;
  log: Logger;
  heartbeatMs?: number;
}

const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_PER_PAGE = 50;
const MAX_PER_PAGE = 100;
const EXCERPT_CHARS = 280;

interface ConversationResponse {
  id: string;
  name: string | null;
  topic: string | null;
  kind: "lobby" | "channel";
  state: "idle" | "running" | "waiting_question";
  question: { id: string; text: string; options: string[] } | null;
  queueLength: number;
  lastReply: { excerpt: string; at: string } | null;
}

interface ConversationListResponse {
  items: ConversationResponse[];
  page: number;
  perPage: number;
  total: number;
}

interface CreateConversationRequest {
  name: string;
  topic: string;
  brief: string;
}

interface MessageRequest {
  text: string;
}

interface QueuedMessageResponse {
  queued: true;
  runInProgress: boolean;
  position: number;
}

class HttpError extends Error {
  readonly status: number;
  readonly title: string;
  readonly headers: Record<string, string>;

  constructor(
    status: number,
    title: string,
    detail?: string,
    headers: Record<string, string> = {},
  ) {
    super(detail ?? title);
    this.status = status;
    this.title = title;
    this.headers = headers;
  }
}

function notFound(detail: string): HttpError {
  return new HttpError(404, "Not Found", detail);
}

function toConversationResponse(
  conversation: Conversation,
): ConversationResponse {
  const { activity } = conversation;
  const question = activity.question;
  return {
    id: conversation.id,
    name: conversation.name ?? null,
    topic: conversation.topic ?? null,
    kind: conversation.lobby ? "lobby" : "channel",
    state: question
      ? "waiting_question"
      : activity.running
        ? "running"
        : "idle",
    question: question
      ? {
          id: question.questionId,
          text: question.question,
          options: question.options ?? [],
        }
      : null,
    queueLength: activity.queued,
    lastReply: activity.lastReply
      ? {
          excerpt: activity.lastReply.text.slice(0, EXCERPT_CHARS),
          at: activity.lastReply.at.toISOString(),
        }
      : null,
  };
}

// Tool arguments stay out of the stream: they can hold credentials.
function toEventResponse(event: RunnerEvent): Record<string, unknown> {
  if (event.type !== "run_progress") {
    return event;
  }
  const { progress } = event;
  return {
    ...event,
    progress:
      progress.type === "tool_start"
        ? { type: progress.type, id: progress.id, tool: progress.tool }
        : progress,
  };
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function text(body: unknown, field: string): string {
  const value = (body as Record<string, unknown> | null)?.[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw new HttpError(
      422,
      "Unprocessable Content",
      `${field} must be a non-empty string`,
    );
  }
  return value;
}

function positiveInteger(
  query: URLSearchParams,
  name: string,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = query.get(name);
  if (raw === null) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new HttpError(
      400,
      "Bad Request",
      `${name} must be an integer from 1 to ${max}`,
    );
  }
  return value;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, "Content Too Large");
    }
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Bad Request", "the body is not valid JSON");
  }
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "content-type": "application/json",
    ...headers,
  });
  response.end(JSON.stringify(body));
}

export class ApiServer {
  private readonly options: ApiOptions;
  private readonly token: Buffer;
  private readonly server: Server;
  private readonly streams = new Set<ServerResponse>();

  constructor(options: ApiOptions) {
    this.options = options;
    this.token = digest(options.token);
    this.server = createServer((request, response) => {
      void this.handle(request, response);
    });
  }

  async listen(port: number, host: string): Promise<AddressInfo> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.server.once("error", reject);
    this.server.listen(port, host, () => resolve());
    await promise;
    this.server.off("error", reject);
    const address = this.server.address() as AddressInfo;
    this.options.log.info(
      { host: address.address, port: address.port },
      "API listening",
    );
    return address;
  }

  // Event streams never end on their own, so they are closed with the server.
  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) =>
      this.server.close(() => resolve()),
    );
    for (const stream of this.streams) {
      stream.end();
    }
    this.server.closeAllConnections();
    await closed;
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const { log } = this.options;
    try {
      this.authenticate(request);
      await this.route(request, response);
    } catch (error) {
      const failure =
        error instanceof HttpError
          ? error
          : new HttpError(500, "Internal Server Error");
      if (!(error instanceof HttpError)) {
        log.error(
          { method: request.method, path: request.url, err: error },
          "API request failed",
        );
      }
      if (response.headersSent) {
        response.end();
        return;
      }
      response.writeHead(failure.status, {
        "content-type": "application/problem+json",
        ...failure.headers,
      });
      response.end(
        JSON.stringify({
          type: "about:blank",
          title: failure.title,
          status: failure.status,
          detail: failure.message,
        }),
      );
    }
  }

  // Both sides are hashed first, so the comparison takes the same time
  // whatever the length of the token presented.
  private authenticate(request: IncomingMessage): void {
    const header = request.headers.authorization ?? "";
    const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!presented || !timingSafeEqual(digest(presented), this.token)) {
      throw new HttpError(
        401,
        "Unauthorized",
        "a valid bearer token is required",
        {
          "www-authenticate": "Bearer",
        },
      );
    }
  }

  private async route(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const url = new URL(request.url ?? "/", "http://api");
    let segments: string[];
    try {
      segments = url.pathname.split("/").slice(1).map(decodeURIComponent);
    } catch {
      throw new HttpError(400, "Bad Request", "the path is not valid");
    }
    const method = request.method ?? "GET";
    const allow = (...methods: string[]) => {
      if (!methods.includes(method)) {
        throw new HttpError(405, "Method Not Allowed", undefined, {
          allow: methods.join(", "),
        });
      }
    };
    const [version, collection, id, sub, ...rest] = segments;
    if (version !== "v1" || rest.length > 0) {
      throw notFound("no such route");
    }
    if (collection === "conversations" && id === undefined) {
      allow("GET", "POST");
      return method === "GET"
        ? this.listConversations(url.searchParams, response)
        : this.createConversation(request, response);
    }
    if (collection === "conversations" && id && sub === undefined) {
      allow("GET");
      return this.getConversation(id, response);
    }
    if (collection === "conversations" && id && sub === "messages") {
      allow("POST");
      return this.postMessage(id, request, response);
    }
    if (collection === "questions" && id && sub === "answers") {
      allow("POST");
      return this.answerQuestion(id, request, response);
    }
    if (collection === "events" && id === undefined) {
      allow("GET");
      return this.streamEvents(request, response);
    }
    throw notFound("no such route");
  }

  private async listConversations(
    query: URLSearchParams,
    response: ServerResponse,
  ): Promise<void> {
    const page = positiveInteger(query, "page", 1);
    const perPage = positiveInteger(
      query,
      "perPage",
      DEFAULT_PER_PAGE,
      MAX_PER_PAGE,
    );
    const conversations = await this.options.bot.conversations();
    const start = (page - 1) * perPage;
    const body: ConversationListResponse = {
      items: conversations
        .slice(start, start + perPage)
        .map(toConversationResponse),
      page,
      perPage,
      total: conversations.length,
    };
    sendJson(response, 200, body);
  }

  private async getConversation(
    id: string,
    response: ServerResponse,
  ): Promise<void> {
    const conversation = await this.options.bot.conversation(id);
    if (!conversation) {
      throw notFound(`no conversation ${id}`);
    }
    sendJson(response, 200, toConversationResponse(conversation));
  }

  private async createConversation(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const body = await readJson(request);
    const input: CreateConversationRequest = {
      name: text(body, "name"),
      topic: text(body, "topic"),
      brief: text(body, "brief"),
    };
    let conversation: Conversation;
    try {
      conversation = await this.options.bot.createConversation(
        this.options.owner,
        input,
      );
    } catch (error) {
      if (error instanceof NoLobbyError) {
        throw new HttpError(503, "Service Unavailable", error.message);
      }
      throw error;
    }
    sendJson(response, 201, toConversationResponse(conversation), {
      location: `/v1/conversations/${encodeURIComponent(conversation.id)}`,
    });
  }

  private async postMessage(
    id: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const body = await readJson(request);
    const input: MessageRequest = { text: text(body, "text") };
    const queued = await this.options.bot.postMessage(
      id,
      this.options.owner,
      input.text,
    );
    if (!queued) {
      throw notFound(`no conversation ${id}`);
    }
    const result: QueuedMessageResponse = { queued: true, ...queued };
    sendJson(response, 202, result);
  }

  private async answerQuestion(
    id: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const body = await readJson(request);
    const input: MessageRequest = { text: text(body, "text") };
    const result = this.options.bot.runner.answer(id, input.text, "api");
    if (result === "unknown") {
      throw notFound(`no question ${id}`);
    }
    if (result === "resolved") {
      throw new HttpError(409, "Conflict", "the question is already answered");
    }
    response.writeHead(204);
    response.end();
  }

  // Server-sent events, with no replay: a client that reconnects reads the
  // conversations again. A comment line keeps idle connections open.
  private streamEvents(
    request: IncomingMessage,
    response: ServerResponse,
  ): void {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    response.write(": connected\n\n");
    this.streams.add(response);
    const unsubscribe = this.options.bot.runner.subscribe((event) => {
      response.write(
        `event: ${event.type}\ndata: ${JSON.stringify(toEventResponse(event))}\n\n`,
      );
    });
    const heartbeat = setInterval(
      () => response.write(": keep-alive\n\n"),
      this.options.heartbeatMs ?? 15_000,
    );
    request.socket.once("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
      this.streams.delete(response);
    });
  }
}
