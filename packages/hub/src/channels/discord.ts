import { setTimeout as sleep } from "node:timers/promises";
import {
  type Attachment,
  type Capabilities,
  type ChannelHub,
  type Conversation,
  fitReply,
  type OutboundFile,
  type Output,
  type StartedSession,
} from "../channel.ts";
import { log } from "../log.ts";

export const DISCORD_CAPABILITIES: Capabilities = {
  buttons: true,
  files: true,
  markdown: true,
  maxLength: 2000,
  live: false,
};

// Discord's own limits: five rows of five buttons, 80 characters a label.
const MAX_BUTTONS = 25;
const MAX_LABEL = 80;

export interface DiscordButton {
  id: string;
  label: string;
  style: "primary" | "secondary" | "danger";
}

export interface DiscordOutgoing {
  content: string;
  buttons: DiscordButton[];
  files: OutboundFile[];
}

export interface DiscordMessage {
  channelId: string;
  // The channel a thread was started in, null outside a thread.
  parentId: string | null;
  direct: boolean;
  authorId: string;
  content: string;
  attachments: {
    name: string;
    contentType: string | null;
    url: string;
    size: number;
    // Discord's duration of a voice message; null for any other file.
    seconds: number | null;
  }[];
}

export interface DiscordClick {
  channelId: string;
  direct: boolean;
  userId: string;
  customId: string;
  label: string;
  acknowledge: () => Promise<void>;
}

// The part of a Discord client the adapter uses, so the tests can drive it without a network.
export interface DiscordGateway {
  start: (handlers: {
    message: (message: DiscordMessage) => void;
    click: (click: DiscordClick) => void;
  }) => Promise<void>;
  stop: () => Promise<void>;
  send: (channelId: string, message: DiscordOutgoing) => Promise<string>;
  // Starts a thread in a server channel and returns its id.
  createThread: (channelId: string, name: string) => Promise<string>;
}

// Text that did not come from the hub's own code is shown as written: no formatting, no
// masked link, no way out of the surrounding markup.
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_~|>#[\]()<-]/g, "\\$&");
}

// The LLM's replies keep their Markdown, but a masked link shows the address it points to.
export function unmaskLinks(text: string): string {
  return text.replace(/\[([^\]\n]*)\]\(/g, "\\[$1\\](");
}

function attachmentKind(contentType: string | null): Attachment["kind"] {
  if (contentType?.startsWith("audio/")) {
    return "voice";
  }
  return contentType?.startsWith("image/") ? "image" : "file";
}

function text(content: string): DiscordOutgoing {
  const fitted = fitReply(
    { type: "reply", text: content },
    { ...DISCORD_CAPABILITIES, files: false },
  );
  return { content: fitted.text, buttons: [], files: [] };
}

export function replyMessage(output: Extract<Output, { type: "reply" }>): DiscordOutgoing {
  const choices = output.choices ?? [];
  const asButtons =
    choices.length <= MAX_BUTTONS && choices.every((choice) => choice.label.length <= MAX_LABEL);
  const fitted = fitReply(
    { ...output, text: unmaskLinks(output.text) },
    { ...DISCORD_CAPABILITIES, buttons: asButtons },
  );
  return {
    content: fitted.text,
    buttons: (fitted.choices ?? []).map((choice, index) => ({
      id: `choice:${index}`,
      label: choice.label,
      style: "secondary",
    })),
    files: fitted.files ?? [],
  };
}

const THREAD_NAME_MAX = 100;

function threadName(session: StartedSession): string {
  const topic = session.label ?? session.cwd.split("/").filter(Boolean).at(-1) ?? "session";
  const name = `${topic} · ${session.sessionId}`.replace(/\s+/g, " ");
  return name.length > THREAD_NAME_MAX ? `${name.slice(0, THREAD_NAME_MAX - 1)}…` : name;
}

// A session's thread, kept across hub restarts.
export interface ThreadLink {
  threadId: string;
  channelId: string;
  sessionId: string;
}

export interface ThreadStore {
  threads(): ThreadLink[];
  addThread(link: ThreadLink): void;
  removeThread(threadId: string): void;
}

export class DiscordChannel {
  #hub: ChannelHub;
  #gateway: DiscordGateway;
  #ownerId: string;
  #channelIds: ReadonlySet<string>;
  #conversations = new Map<string, Conversation>();
  #order = new Map<string, Promise<unknown>>();
  // The sessions that have a thread of their own, by thread id.
  #sessionThreads = new Map<string, { sessionId: string; conversation: Conversation }>();
  #threadStore: ThreadStore | undefined;
  #onStatus: (available: boolean) => void;
  #retry: { initialMs: number; maxMs: number };
  #stopped = new AbortController();

  constructor(options: {
    hub: ChannelHub;
    gateway: DiscordGateway;
    ownerId: string;
    channelIds?: readonly string[];
    threadStore?: ThreadStore;
    onStatus?: (available: boolean) => void;
    retry?: { initialMs: number; maxMs: number };
  }) {
    this.#hub = options.hub;
    this.#gateway = options.gateway;
    this.#ownerId = options.ownerId;
    this.#channelIds = new Set(options.channelIds ?? []);
    this.#threadStore = options.threadStore;
    this.#onStatus = options.onStatus ?? (() => {});
    this.#retry = options.retry ?? { initialMs: 1000, maxMs: 5 * 60 * 1000 };
    this.#restoreThreads();
  }

  // A thread whose session the hub no longer runs (ended, lost, or unknown) is forgotten.
  #restoreThreads(): void {
    for (const link of this.#threadStore?.threads() ?? []) {
      const conversation = this.#threadConversation(
        link.channelId,
        link.sessionId,
        () => link.threadId,
      );
      if (this.#hub.resumeSession(link.sessionId, conversation)) {
        this.#sessionThreads.set(link.threadId, { sessionId: link.sessionId, conversation });
      } else {
        this.#threadStore?.removeThread(link.threadId);
      }
    }
  }

  // Starts the gateway, again with a doubling delay after each failure, until it is up or the
  // channel is stopped. Once up, discord.js reconnects a dropped connection by itself.
  async connect(): Promise<void> {
    for (let delay = this.#retry.initialMs; !this.#stopped.signal.aborted; ) {
      try {
        await this.start();
        this.#onStatus(true);
        return;
      } catch (error) {
        log.error("discord.start_failed", { error, retryInMs: delay });
        this.#onStatus(false);
        await sleep(delay, undefined, { signal: this.#stopped.signal }).catch(() => {});
        delay = Math.min(delay * 2, this.#retry.maxMs);
      }
    }
  }

  start(): Promise<void> {
    return this.#gateway.start({
      message: (message) => this.#message(message),
      click: (click) => void this.#click(click),
    });
  }

  async stop(): Promise<void> {
    this.#stopped.abort();
    for (const conversation of this.#conversations.values()) {
      this.#hub.disconnect(conversation.id);
    }
    await Promise.allSettled(this.#order.values());
    await this.#gateway.stop();
  }

  // The owner, in a direct message or a configured channel, or in a thread of one: a thread
  // takes its parent's authorization. Anything else is ignored without a reply, so session
  // output never shows where others can read it.
  #accepts(userId: string, channelId: string, parentId: string | null, direct: boolean): boolean {
    return (
      userId === this.#ownerId &&
      (direct ||
        this.#channelIds.has(channelId) ||
        (parentId !== null && this.#channelIds.has(parentId)))
    );
  }

  #message(message: DiscordMessage): void {
    if (!this.#accepts(message.authorId, message.channelId, message.parentId, message.direct)) {
      log.debug("discord.message.ignored", { channel: message.channelId });
      return;
    }
    log.debug("discord.message", {
      channel: message.channelId,
      attachments: message.attachments.length,
    });
    const own = this.#sessionThreads.get(message.channelId);
    if (own) {
      if (message.attachments.length > 0) {
        own.conversation.send({
          type: "notice",
          text: "Attachments are not read: the session takes text.",
        });
      }
      this.#hub.sendToSession(own.conversation, own.sessionId, message.content);
      return;
    }
    const conversation = this.#conversation(
      message.channelId,
      !message.direct && message.parentId === null,
    );
    this.#hub.receive(conversation, {
      channel: "discord",
      user: message.authorId,
      text: message.content,
      attachments: message.attachments.map((attachment) => ({
        kind: attachmentKind(attachment.contentType),
        ...attachment,
      })),
    });
  }

  async #click(click: DiscordClick): Promise<void> {
    if (!this.#accepts(click.userId, click.channelId, null, click.direct)) {
      log.debug("discord.click.ignored", { channel: click.channelId });
      return;
    }
    try {
      await click.acknowledge();
    } catch (error) {
      log.warning("discord.click.ack_failed", { channel: click.channelId, error });
    }
    const conversation = this.#conversation(click.channelId, false);
    if (click.customId.startsWith("choice:")) {
      this.#hub.receive(conversation, {
        channel: "discord",
        user: click.userId,
        text: click.label,
        attachments: [],
      });
      return;
    }
    log.warning("discord.click.unknown", { customId: click.customId });
  }

  // A server channel's conversation gives the sessions it starts a thread each; a direct
  // message cannot hold threads, and a thread cannot hold another.
  #conversation(channelId: string, threads: boolean): Conversation {
    let conversation = this.#conversations.get(channelId);
    if (!conversation) {
      conversation = {
        id: `discord:${channelId}`,
        channel: "discord",
        capabilities: DISCORD_CAPABILITIES,
        send: (output) => this.#send(channelId, output),
        ...(threads ? { openSession: (session) => this.#openThread(channelId, session) } : {}),
      };
      this.#conversations.set(channelId, conversation);
      this.#hub.connect(conversation);
    }
    return conversation;
  }

  // The thread is started in the channel's own order of messages, so what the session
  // sends first lands in it. Where Discord refuses the thread, the session's output goes to
  // the channel instead.
  #openThread(channelId: string, session: StartedSession): Conversation {
    let threadId: string | null = null;
    const conversation = this.#threadConversation(
      channelId,
      session.sessionId,
      () => threadId ?? channelId,
    );
    void this.#inOrder(channelId, async () => {
      threadId = await this.#gateway.createThread(channelId, threadName(session));
      this.#sessionThreads.set(threadId, { sessionId: session.sessionId, conversation });
      this.#threadStore?.addThread({ threadId, channelId, sessionId: session.sessionId });
    });
    return conversation;
  }

  #threadConversation(channelId: string, sessionId: string, to: () => string): Conversation {
    return {
      id: `discord:session:${sessionId}`,
      channel: "discord",
      capabilities: DISCORD_CAPABILITIES,
      send: (output) => this.#send(channelId, output, to),
    };
  }

  #send(channelId: string, output: Output, to: () => string = () => channelId): void {
    switch (output.type) {
      case "reply":
        void this.#post(channelId, replyMessage(output), to);
        break;
      case "notice":
      case "error":
        void this.#post(channelId, text(escapeMarkdown(output.text)), to);
        break;
      case "queued":
        void this.#post(channelId, text(`Queued, position ${output.position}.`), to);
        break;
      case "sessions":
      case "budget":
      case "waiting":
      case "activity":
        break;
    }
  }

  #post(
    channelId: string,
    message: DiscordOutgoing,
    to: () => string = () => channelId,
  ): Promise<string | null> {
    return this.#inOrder(channelId, () => this.#gateway.send(to(), message));
  }

  // Messages to one channel go out one at a time, in the order the hub produced them.
  #inOrder<T>(channelId: string, task: () => Promise<T>): Promise<T | null> {
    const previous = this.#order.get(channelId) ?? Promise.resolve();
    const next = previous
      .then(() => task())
      .catch((error: unknown) => {
        log.error("discord.send.failed", { channel: channelId, error });
        return null;
      });
    this.#order.set(channelId, next);
    return next;
  }
}
