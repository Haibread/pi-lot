import { setTimeout as sleep } from "node:timers/promises";
import {
  ChannelFactory,
  type ChannelRef,
  describeRoom,
  type NewChannel,
  type RoomDescription,
} from "./channels.ts";
import { renderMarkdown, splitMessage } from "./format.ts";
import type { Logger } from "./log.ts";
import {
  type ChatApi,
  type MatrixEvent,
  MediaTooLargeError,
  type SyncResponse,
} from "./matrix.ts";
import { isSpaceInvite, SpaceFollower } from "./spaces.ts";
import { BotState } from "./state.ts";
import {
  type AgentProgress,
  DEFAULT_STATUS_OPTIONS,
  interruptedStatus,
  StatusMessage,
  type StatusOptions,
} from "./status.ts";

export interface AgentImage {
  data: string;
  mimeType: string;
}

export interface Prompt {
  text: string;
  images: AgentImage[];
  sender: string;
}

export interface ChannelRequest extends NewChannel {
  brief: string;
}

export interface RoomContext {
  lobby: boolean;
  topic?: string;
  createChannel?: (request: ChannelRequest) => Promise<ChannelRef>;
  askUser: (
    question: string,
    options?: string[],
    signal?: AbortSignal,
  ) => Promise<string>;
}

// Element Web renders only the unstable MSC3381 poll events, not m.poll.*.
export const POLL_START = "org.matrix.msc3381.poll.start";
export const POLL_RESPONSE = "org.matrix.msc3381.poll.response";
export const POLL_END = "org.matrix.msc3381.poll.end";
const POLL_TEXT = "org.matrix.msc1767.text";

export function formatQuestion(question: string, options?: string[]): string {
  const lines = [`❓ ${question}`];
  if (options?.length) {
    lines.push(
      "",
      ...options.map((option, index) => `${index + 1}. ${option}`),
    );
  }
  return lines.join("\n");
}

// Clients without polls show the text, numbered: a bare number still answers.
export function questionPoll(
  question: string,
  options: string[],
): Record<string, unknown> {
  return {
    [POLL_TEXT]: formatQuestion(question, options),
    [POLL_START]: {
      kind: "org.matrix.msc3381.poll.disclosed",
      max_selections: 1,
      question: { [POLL_TEXT]: question },
      answers: options.map((option, index) => ({
        id: String(index + 1),
        [POLL_TEXT]: option,
      })),
    },
  };
}

export function pollEnd(pollId: string, text: string): Record<string, unknown> {
  return {
    "m.relates_to": { rel_type: "m.reference", event_id: pollId },
    [POLL_END]: {},
    [POLL_TEXT]: text,
  };
}

// A bare number picks the option it numbers; anything else is a free answer.
export function resolveAnswer(answer: string, options?: string[]): string {
  const choice = Number(answer.trim());
  if (
    options &&
    Number.isInteger(choice) &&
    choice >= 1 &&
    choice <= options.length
  ) {
    return options[choice - 1];
  }
  return answer;
}

// Clients that still quote the message they reply to put the quote first, as
// "> " lines followed by a blank line.
export function stripReplyFallback(body: string): string {
  const lines = body.split("\n");
  let start = 0;
  while (start < lines.length && lines[start].startsWith(">")) {
    start++;
  }
  if (start === 0 || lines[start] !== "") {
    return body;
  }
  return lines.slice(start + 1).join("\n");
}

interface Relation {
  rel_type?: string;
  event_id?: string;
  "m.in_reply_to"?: { event_id?: string };
}

interface Question {
  asker: string;
  options?: string[];
  eventId?: string;
  resolve: (answer: string) => void;
  reject: (error: Error) => void;
}

// While a question waits, the person who started the run answers with their
// next message; anyone allowed answers by voting in the poll or by replying to
// the question, in a thread or with a reply.
function answerTo(question: Question, event: MatrixEvent): string | undefined {
  const relation = event.content["m.relates_to"] as Relation | undefined;
  const aboutQuestion =
    question.eventId !== undefined &&
    (relation?.event_id === question.eventId ||
      relation?.["m.in_reply_to"]?.event_id === question.eventId);
  if (event.type === POLL_RESPONSE) {
    if (!aboutQuestion || relation?.rel_type !== "m.reference") {
      return undefined;
    }
    const response = event.content[POLL_RESPONSE] as
      | { answers?: unknown }
      | undefined;
    const id = Array.isArray(response?.answers) ? response.answers[0] : null;
    return typeof id === "string"
      ? question.options?.[Number(id) - 1]
      : undefined;
  }
  const body = event.content.body;
  if (
    event.type !== "m.room.message" ||
    event.content.msgtype !== "m.text" ||
    typeof body !== "string" ||
    relation?.rel_type === "m.replace" ||
    (event.sender !== question.asker && !aboutQuestion)
  ) {
    return undefined;
  }
  return resolveAnswer(stripReplyFallback(body), question.options);
}

function isNewSessionCommand(event: MatrixEvent): boolean {
  const relation = event.content["m.relates_to"] as Relation | undefined;
  return (
    event.type === "m.room.message" &&
    event.content.msgtype === "m.text" &&
    typeof event.content.body === "string" &&
    event.content.body.trim() === NEW_SESSION_COMMAND &&
    relation?.rel_type !== "m.replace"
  );
}

export interface ReplyOptions {
  room: RoomContext;
  onProgress?: (progress: AgentProgress) => void;
  signal?: AbortSignal;
}

export interface Agent {
  reply(roomId: string, prompt: Prompt, options: ReplyOptions): Promise<string>;
  // Starts the room on an empty conversation; earlier ones are kept aside.
  reset(roomId: string): Promise<void>;
}

export interface BotOptions {
  userId: string;
  allowedUsers: ReadonlySet<string>;
  allowedSpaces?: ReadonlySet<string>;
  lobbyRoomId?: string;
  chat: ChatApi;
  agent: Agent;
  log: Logger;
  state?: BotState;
  typingRefreshMs?: number;
  status?: Partial<StatusOptions>;
}

export const ENCRYPTED_ROOM_NOTICE =
  "This room is end-to-end encrypted and I cannot read it. Create a room with encryption turned off and invite me there.";

export const SUPPORTED_IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

// The Anthropic API rejects an image whose base64 encoding exceeds 5 MiB.
export const MAX_IMAGE_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4);

export const UNSUPPORTED_IMAGE_NOTICE =
  "I can only read PNG, JPEG, GIF and WebP images.";

export const IMAGE_TOO_LARGE_NOTICE = `This image is too large for the model: the limit is ${(MAX_IMAGE_BYTES / 1_000_000).toFixed(1)} MB.`;

export const IMAGE_DOWNLOAD_FAILED_NOTICE = "I could not download this image.";

export const INTERRUPTED_NOTICE =
  "⏹ Interrupted by a restart. Send a message to pick up where I left off.";

export const RESTART_OUTCOME = "The question was abandoned: the bot restarted.";

export const NEW_SESSION_COMMAND = "!new";

export const NEW_SESSION_ABANDON =
  "the question was abandoned: the room starts a new conversation, so stop here";

export const NEW_SESSION_NOTICE =
  "🆕 New conversation: I no longer see what was said here before.";

interface PendingImages {
  images: AgentImage[];
  eventIds: string[];
}

export class Bot {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly warnedEncryptedRooms = new Set<string>();
  private readonly pendingImages = new Map<string, PendingImages>();
  private readonly questions = new Map<string, Question>();
  private readonly shutdown = new AbortController();
  private stopping = false;

  private readonly options: BotOptions;
  private readonly state: BotState;
  private readonly spaces: SpaceFollower;
  private readonly channels: ChannelFactory;

  constructor(options: BotOptions) {
    this.options = options;
    this.state = options.state ?? BotState.inMemory();
    this.channels = new ChannelFactory(
      options.chat,
      options.userId,
      options.log,
    );
    this.spaces = new SpaceFollower({
      allowedSpaces: options.allowedSpaces ?? new Set(),
      chat: options.chat,
      log: options.log,
    });
  }

  // Before the first sync: settles what a crash left behind, takes the
  // messages that were waiting back in, then follows the spaces.
  async start(): Promise<void> {
    await this.recoverRuns();
    await this.replayPending();
    this.spaces.start();
  }

  // An initial sync is the bot's first ever, or after its state was lost: its
  // timelines are history. `since` is the token the sync started from; a
  // timeline Synapse truncated is completed from it.
  async handleSync(
    sync: SyncResponse,
    initial: boolean,
    since?: string,
  ): Promise<void> {
    this.spaces.trackMembership(sync);
    for (const [roomId, room] of Object.entries(sync.rooms?.invite ?? {})) {
      this.handleInvite(roomId, room.invite_state?.events ?? []);
    }
    if (initial) {
      return;
    }
    for (const [roomId, room] of Object.entries(sync.rooms?.join ?? {})) {
      let events = room.timeline?.events ?? [];
      const prevBatch = room.timeline?.prev_batch;
      if (room.timeline?.limited && prevBatch && since) {
        events = [
          ...(await this.missedEvents(roomId, prevBatch, since)),
          ...events,
        ];
      }
      this.spaces.onTimeline(roomId, events);
      for (const event of events) {
        this.handleEvent(roomId, event);
      }
    }
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.queues.values(), this.spaces.drain()]);
  }

  // Runs still going after the grace period are aborted. Messages queued
  // behind them stay pending, for the next start to answer.
  async stop(graceMs: number): Promise<void> {
    this.stopping = true;
    const finished = await Promise.race([
      this.drain().then(() => true),
      sleep(graceMs).then(() => false),
    ]);
    if (!finished) {
      this.options.log.info("aborting the runs still going");
      this.shutdown.abort();
      await this.drain();
    }
  }

  private async missedEvents(
    roomId: string,
    from: string,
    to: string,
  ): Promise<MatrixEvent[]> {
    const { chat, log } = this.options;
    try {
      const events = await chat.getEventsBetween(roomId, from, to);
      log.info({ roomId, events: events.length }, "fetched missed events");
      return events;
    } catch (error) {
      log.warn({ roomId, err: error }, "cannot fetch missed events");
      return [];
    }
  }

  private async recoverRuns(): Promise<void> {
    const { chat, log } = this.options;
    for (const [roomId, run] of this.state.runs()) {
      log.info({ roomId }, "a run was interrupted by a crash");
      try {
        if (run.statusEventId && run.statusBody) {
          const body = interruptedStatus(run.statusBody);
          await chat.editText(
            roomId,
            run.statusEventId,
            body,
            renderMarkdown(body),
          );
        }
        if (run.pollEventId) {
          await chat.sendEvent(
            roomId,
            POLL_END,
            pollEnd(run.pollEventId, RESTART_OUTCOME),
          );
        }
        await chat.sendText(roomId, INTERRUPTED_NOTICE);
      } catch (error) {
        log.warn({ roomId, err: error }, "cannot report the interrupted run");
      }
      this.state.endRun(roomId);
    }
  }

  // A brief goes first: its room was created for it, so it was there before
  // any message.
  private async replayPending(): Promise<void> {
    const { chat, log } = this.options;
    for (const roomId of this.state.briefs()) {
      log.info({ roomId }, "replaying a channel brief");
      this.enqueueBrief(roomId);
    }
    for (const [roomId, eventIds] of this.state.pending()) {
      log.info(
        { roomId, events: eventIds.length },
        "replaying pending messages",
      );
      for (const eventId of eventIds) {
        let event: MatrixEvent;
        try {
          event = await chat.getEvent(roomId, eventId);
        } catch (error) {
          log.warn(
            { roomId, eventId, err: error },
            "cannot fetch a pending message",
          );
          this.state.complete(roomId, [eventId]);
          continue;
        }
        if (!this.handleEvent(roomId, { ...event, event_id: eventId }, true)) {
          log.info(
            { roomId, eventId },
            "a pending message no longer calls for an answer",
          );
          this.state.complete(roomId, [eventId]);
        }
      }
    }
  }

  private handleInvite(roomId: string, events: MatrixEvent[]): void {
    const { userId, allowedUsers, chat, log } = this.options;
    const invite = events.find(
      (event) =>
        event.type === "m.room.member" &&
        event.state_key === userId &&
        event.content.membership === "invite",
    );
    if (!invite) {
      return;
    }
    if (isSpaceInvite(events)) {
      this.spaces.onSpaceInvite(roomId, invite.sender);
      return;
    }
    if (!allowedUsers.has(invite.sender)) {
      log.info(
        { roomId, inviter: invite.sender },
        "ignoring invite from a user outside the allowlist",
      );
      return;
    }
    this.enqueue(roomId, async () => {
      await chat.joinRoom(roomId);
      log.info({ roomId, inviter: invite.sender }, "joined room");
    });
  }

  // A replayed event is one taken in before a restart, already pending.
  // Returns whether the event was taken in, to be answered.
  private handleEvent(
    roomId: string,
    event: MatrixEvent,
    replay = false,
  ): boolean {
    const { userId, allowedUsers, chat, log } = this.options;
    if (event.sender === userId) {
      return false;
    }
    if (
      !replay &&
      event.event_id &&
      this.state.isKnown(roomId, event.event_id)
    ) {
      log.debug({ roomId, eventId: event.event_id }, "event already taken in");
      return false;
    }
    if (!allowedUsers.has(event.sender)) {
      log.debug(
        { roomId, sender: event.sender, type: event.type },
        "ignoring event from a user outside the allowlist",
      );
      return false;
    }
    if (event.type === "m.room.encrypted") {
      if (!this.warnedEncryptedRooms.has(roomId)) {
        this.warnedEncryptedRooms.add(roomId);
        this.enqueue(roomId, async () => {
          await chat.sendText(roomId, ENCRYPTED_ROOM_NOTICE);
        });
      }
      return false;
    }
    const question = this.questions.get(roomId);
    // A question would hold the queue, and so the new conversation, until
    // someone answers it: it is abandoned, and the run ends without it.
    if (isNewSessionCommand(event)) {
      if (question) {
        log.info({ roomId }, "abandoning the question for a new conversation");
        this.questions.delete(roomId);
        question.reject(new Error(NEW_SESSION_ABANDON));
      }
      const eventIds = this.track(roomId, event);
      this.enqueue(roomId, () => this.startNewSession(roomId, eventIds));
      return true;
    }
    // The room's queue is busy with the run that asked, so the answer goes
    // straight to it instead of queuing behind it.
    const answer = question && answerTo(question, event);
    if (question && answer !== undefined) {
      log.debug({ roomId, sender: event.sender }, "event answers a question");
      this.questions.delete(roomId);
      question.resolve(answer);
      return false;
    }
    const body = event.content.body;
    const relation = event.content["m.relates_to"] as Relation | undefined;
    if (
      event.type === "m.room.message" &&
      event.content.msgtype === "m.image" &&
      relation?.rel_type !== "m.replace"
    ) {
      return this.handleImage(roomId, event);
    }
    if (
      event.type !== "m.room.message" ||
      event.content.msgtype !== "m.text" ||
      typeof body !== "string" ||
      relation?.rel_type === "m.replace"
    ) {
      log.debug(
        { roomId, type: event.type, eventId: event.event_id },
        "ignoring non-text event",
      );
      return false;
    }
    log.debug(
      { roomId, sender: event.sender, eventId: event.event_id },
      "queuing message for the agent",
    );
    const eventIds = this.track(roomId, event);
    this.enqueue(roomId, () => {
      const pending = this.takePendingImages(roomId);
      return this.answer(
        roomId,
        { text: body, images: pending.images, sender: event.sender },
        [...pending.eventIds, ...eventIds],
      );
    });
    return true;
  }

  // A tracked event stays pending, and is replayed after a restart, until the
  // run it starts begins or it is otherwise dealt with.
  private track(roomId: string, event: MatrixEvent): string[] {
    if (!event.event_id) {
      return [];
    }
    this.state.addPending(roomId, event.event_id);
    return [event.event_id];
  }

  private async startNewSession(
    roomId: string,
    eventIds: string[],
  ): Promise<void> {
    const { agent, chat, log } = this.options;
    const images = this.takePendingImages(roomId);
    this.state.complete(roomId, [...images.eventIds, ...eventIds]);
    await agent.reset(roomId);
    log.info({ roomId }, "started a new conversation");
    await chat.sendText(roomId, NEW_SESSION_NOTICE);
  }

  // An image with a caption is a prompt on its own; an image without one waits
  // for the room's next text message, which carries it to the agent.
  private handleImage(roomId: string, event: MatrixEvent): boolean {
    const { chat, log } = this.options;
    const { url, body, filename, info } = event.content as {
      url?: unknown;
      body?: unknown;
      filename?: unknown;
      info?: { mimetype?: unknown };
    };
    if (typeof url !== "string") {
      return false;
    }
    const mimeType = info?.mimetype;
    if (typeof mimeType !== "string" || !SUPPORTED_IMAGE_TYPES.has(mimeType)) {
      this.enqueue(roomId, async () => {
        await chat.sendText(roomId, UNSUPPORTED_IMAGE_NOTICE);
      });
      return false;
    }
    const caption =
      typeof filename === "string" &&
      typeof body === "string" &&
      body !== filename
        ? body
        : undefined;

    const eventIds = this.track(roomId, event);
    this.enqueue(roomId, async () => {
      let bytes: Uint8Array;
      try {
        bytes = await chat.downloadMedia(url, MAX_IMAGE_BYTES);
      } catch (error) {
        this.state.complete(roomId, eventIds);
        if (error instanceof MediaTooLargeError) {
          log.info({ roomId }, "image too large");
          await chat.sendText(roomId, IMAGE_TOO_LARGE_NOTICE);
        } else {
          log.warn({ roomId, err: error }, "image download failed");
          await chat.sendText(roomId, IMAGE_DOWNLOAD_FAILED_NOTICE);
        }
        return;
      }
      const image = { data: Buffer.from(bytes).toString("base64"), mimeType };
      const pending = this.takePendingImages(roomId);
      const images = [...pending.images, image];
      const imageEventIds = [...pending.eventIds, ...eventIds];
      if (caption) {
        await this.answer(
          roomId,
          { text: caption, images, sender: event.sender },
          imageEventIds,
        );
      } else {
        this.pendingImages.set(roomId, { images, eventIds: imageEventIds });
        log.debug(
          { roomId, pending: images.length },
          "image waiting for a text message",
        );
      }
    });
    return true;
  }

  private takePendingImages(roomId: string): PendingImages {
    const pending = this.pendingImages.get(roomId) ?? {
      images: [],
      eventIds: [],
    };
    this.pendingImages.delete(roomId);
    return pending;
  }

  // The prompt's events are done once the run starts: the session holds the
  // prompt from then on, and a run cut short is reported, not replayed.
  private async answer(
    roomId: string,
    prompt: Prompt,
    eventIds: string[],
  ): Promise<void> {
    const { chat, agent, log } = this.options;
    this.state.complete(roomId, eventIds);
    this.state.startRun(roomId);
    const setTyping = (typing: boolean) =>
      chat.setTyping(roomId, typing).catch((error: unknown) => {
        log.debug({ roomId, err: error }, "typing notification failed");
      });

    await setTyping(true);
    const refresh = setInterval(() => {
      if (!this.questions.has(roomId)) {
        void setTyping(true);
      }
    }, this.options.typingRefreshMs ?? 20_000);
    const status = new StatusMessage(
      roomId,
      chat,
      { ...DEFAULT_STATUS_OPTIONS, ...this.options.status },
      log,
      (statusEventId, statusBody) =>
        this.state.updateRun(roomId, { statusEventId, statusBody }),
    );
    try {
      const startedAt = Date.now();
      const reply = await agent.reply(roomId, prompt, {
        room: await this.roomContext(roomId, prompt.sender),
        onProgress: (progress) => status.onProgress(progress),
        signal: this.shutdown.signal,
      });
      await status.finish("done");
      log.info(
        { roomId, durationMs: Date.now() - startedAt, chars: reply.length },
        "agent replied",
      );
      for (const chunk of splitMessage(reply.trim() || "(no answer)")) {
        await chat.sendText(roomId, chunk, renderMarkdown(chunk));
      }
    } catch (error) {
      if (this.shutdown.signal.aborted) {
        await status.finish("interrupted");
        log.info({ roomId }, "run interrupted by the shutdown");
        await chat.sendText(roomId, INTERRUPTED_NOTICE);
        return;
      }
      await status.finish("failed");
      log.error({ roomId, err: error }, "agent failed to reply");
      const reason = error instanceof Error ? error.message : String(error);
      await chat.sendText(roomId, `The agent failed: ${reason}`);
    } finally {
      clearInterval(refresh);
      this.state.endRun(roomId);
      await setTyping(false);
    }
  }

  private async roomContext(
    roomId: string,
    sender: string,
  ): Promise<RoomContext> {
    const { chat, log, lobbyRoomId } = this.options;
    const state = await chat.getRoomState(roomId).catch((error: unknown) => {
      log.warn({ roomId, err: error }, "cannot read the room state");
      return [];
    });
    const lobby = roomId === lobbyRoomId;
    return {
      lobby,
      topic: this.trustedTopic(roomId, describeRoom(state)),
      createChannel: lobby
        ? (request) => this.openChannel(roomId, sender, request)
        : undefined,
      askUser: (question, options, signal) =>
        this.askUser(roomId, sender, question, options, signal),
    };
  }

  // The topic is read as instructions, so only one set by an allowed user, or
  // by the bot for a channel it created, is taken.
  private trustedTopic(
    roomId: string,
    { topic, topicSender }: RoomDescription,
  ): string | undefined {
    const { userId, allowedUsers, log } = this.options;
    if (!topic || !topicSender) {
      return undefined;
    }
    if (topicSender !== userId && !allowedUsers.has(topicSender)) {
      log.warn(
        { roomId, sender: topicSender },
        "ignoring a room topic set by a user outside the allowlist",
      );
      return undefined;
    }
    return topic;
  }

  // The question is registered before it is sent, so an answer that arrives
  // in the same sync as the question's own echo is not lost.
  private async askUser(
    roomId: string,
    asker: string,
    question: string,
    options?: string[],
    signal?: AbortSignal,
  ): Promise<string> {
    const { chat, log } = this.options;
    if (this.questions.has(roomId)) {
      throw new Error("another question is already waiting for an answer");
    }
    if (signal?.aborted) {
      throw new Error("the question was abandoned");
    }
    const {
      promise: answered,
      resolve,
      reject,
    } = Promise.withResolvers<string>();
    // Abandoned while the question is still being sent, nothing awaits it yet.
    answered.catch(() => undefined);
    const entry: Question = { asker, options, resolve, reject };
    this.questions.set(roomId, entry);
    const abort = () => {
      if (this.questions.get(roomId) === entry) {
        this.questions.delete(roomId);
        entry.reject(new Error("the question was abandoned"));
      }
    };
    signal?.addEventListener("abort", abort, { once: true });

    const poll = options?.length ? options : undefined;
    let outcome = "The question was abandoned.";
    try {
      if (poll) {
        entry.eventId = await chat.sendEvent(
          roomId,
          POLL_START,
          questionPoll(question, poll),
        );
        this.state.updateRun(roomId, { pollEventId: entry.eventId });
      } else {
        const text = formatQuestion(question);
        entry.eventId = await chat.sendText(roomId, text, renderMarkdown(text));
      }
      await chat.setTyping(roomId, false).catch(() => undefined);
      log.info({ roomId, poll: Boolean(poll) }, "waiting for an answer");
      const answer = await answered;
      outcome = `Answer: ${answer}`;
      void chat.setTyping(roomId, true).catch(() => undefined);
      return answer;
    } finally {
      signal?.removeEventListener("abort", abort);
      if (this.questions.get(roomId) === entry) {
        this.questions.delete(roomId);
      }
      if (poll && entry.eventId) {
        if (this.shutdown.signal.aborted) {
          outcome = RESTART_OUTCOME;
        }
        this.state.updateRun(roomId, { pollEventId: undefined });
        await chat
          .sendEvent(roomId, POLL_END, pollEnd(entry.eventId, outcome))
          .catch((error: unknown) => {
            log.warn({ roomId, err: error }, "cannot end the poll");
          });
      }
    }
  }

  // The brief is recorded, and written, before the lobby hears of the channel,
  // so that a stop or a crash before its run starts leaves it to the next
  // start rather than an empty room.
  private async openChannel(
    lobbyRoomId: string,
    requester: string,
    request: ChannelRequest,
  ): Promise<ChannelRef> {
    const ref = await this.channels.create(lobbyRoomId, requester, request);
    this.state.setBrief(ref.roomId, { text: request.brief, sender: requester });
    await this.state.flush().catch((error: unknown) => {
      this.options.log.warn(
        { roomId: ref.roomId, err: error },
        "cannot write the channel brief",
      );
    });
    this.enqueueBrief(ref.roomId);
    return ref;
  }

  // The brief is both posted in the new channel, so people see what it is
  // about, and sent as the channel's first prompt, so the agent starts on it.
  private enqueueBrief(roomId: string): void {
    const { chat } = this.options;
    this.enqueue(roomId, async () => {
      const brief = this.state.brief(roomId);
      if (!brief) {
        return;
      }
      const intro = `📋 **Brief from the lobby**

${brief.text}`;
      await chat.sendText(roomId, intro, renderMarkdown(intro));
      this.state.clearBrief(roomId);
      await this.answer(
        roomId,
        { text: brief.text, images: [], sender: brief.sender },
        [],
      );
    });
  }

  private enqueue(roomId: string, task: () => Promise<void>): void {
    const previous = this.queues.get(roomId) ?? Promise.resolve();
    const next = previous
      .then(() => (this.stopping ? undefined : task()))
      .catch((error: unknown) => {
        this.options.log.error({ roomId, err: error }, "room task failed");
      });
    this.queues.set(roomId, next);
    void next.finally(() => {
      if (this.queues.get(roomId) === next) {
        this.queues.delete(roomId);
      }
    });
  }
}
