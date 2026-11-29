import type { ClientActivity, ClientSession, Delivery, WorkerEvent } from "@pi-lot/protocol";
import type { QueueLevel } from "@pi-lot/protocol/link";
import { ActivityLog } from "./activity.ts";
import type { Agent } from "./agent.ts";
import type {
  Attachment,
  ChannelHub,
  Conversation,
  Inbound,
  OutboundFile,
  Output,
} from "./channel.ts";
import { log } from "./log.ts";
import { ENDED, type Registry, type SessionRecord } from "./registry.ts";
import { untrusted } from "./untrusted.ts";
import { TRANSCRIBED, type Voice } from "./voice.ts";

interface Turn {
  conversation: Conversation;
  text: string;
  // Heard in the queue, so the owner's messages keep their order; the reply is spoken too.
  voice?: Attachment;
}

export const VOICE_OFF = "Voice messages are off: the hub has no speech API key.";

interface Notice {
  text: string;
  to: "last" | "live" | "all";
  // A session's notice goes to its own conversation when it has one.
  sessionId?: string;
  // The session's result, shown after the notice in that conversation.
  result?: string;
}

const SESSIONS_EVERY_MS = 1000;

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function unavailableText(channel: string): string {
  return `${channel} is unavailable: replies do not reach it until it reconnects.`;
}

function sessionName(session: SessionRecord): string {
  return session.label ? `"${session.label}" (${session.sessionId})` : session.sessionId;
}

export function queueAlert(name: string, level: QueueLevel, size: number, limit: number): string {
  if (level === "full") {
    return `The queue to ${name} is full (${limit} messages): it refuses new sessions and messages until the workstation catches up.`;
  }
  if (level === "high") {
    return `The queue to ${name} holds ${size} of ${limit} messages: the workstation is offline or not keeping up.`;
  }
  return `The queue to ${name} is back to normal (${size} of ${limit} messages).`;
}

export class Hub implements ChannelHub {
  readonly registry: Registry;
  #agent: Agent;
  #conversations = new Map<string, Conversation>();
  #lastActive: string | null = null;
  #queue: Turn[] = [];
  #busy = false;
  #pending: string[] = [];
  #idle: Promise<void> = Promise.resolve();
  #markIdle: () => void = () => {};
  #sessionsDirty = false;
  #sessionsTimer: ReturnType<typeof setTimeout> | undefined;
  #sessionsEveryMs: number;
  #unavailable = new Set<string>();
  #activity = new ActivityLog();
  // The session each live conversation shows, by conversation id.
  #following = new Map<string, string>();
  // The conversation each session has of its own, by session id, and the one whose turn is
  // running: a session started in that turn is given a place by it.
  #sessionConversations = new Map<string, Conversation>();
  #turnConversation: Conversation | null = null;
  #voice: Voice | undefined;

  constructor(options: {
    registry: Registry;
    agent: Agent;
    sessionsEveryMs?: number;
    voice?: Voice;
  }) {
    this.#voice = options.voice;
    this.#sessionsEveryMs = options.sessionsEveryMs ?? SESSIONS_EVERY_MS;
    this.registry = options.registry;
    this.#agent = options.agent;
    // The agent starts sessions only during a turn: the conversation of that turn gives each a place.
    this.registry.onCreated((session) => this.#givePlace(this.#turnConversation, session));
    // A worker's hello saves every session it reports: one list per tick, not one per session.
    this.registry.onChange(() => {
      if (this.#sessionsDirty) {
        return;
      }
      this.#sessionsDirty = true;
      queueMicrotask(() => {
        this.#sessionsDirty = false;
        this.#toLive(this.sessionsOutput());
      });
    });
  }

  sessionSummaries(): ClientSession[] {
    return [...this.registry.sessions.values()].map((s) => {
      const { turn, context } = this.#activity.snapshot(s.sessionId);
      return {
        sessionId: s.sessionId,
        workstation: s.worker,
        cwd: s.cwd,
        label: s.label ?? null,
        status: s.status,
        cost: s.cost,
        result: s.result ?? null,
        turn,
        context,
      };
    });
  }

  sessionsOutput(): Output {
    return { type: "sessions", sessions: this.sessionSummaries() };
  }

  #toLive(output: Output): void {
    for (const conversation of this.#conversations.values()) {
      if (conversation.capabilities.live) {
        conversation.send(output);
      }
    }
  }

  connect(conversation: Conversation): void {
    this.#conversations.set(conversation.id, conversation);
    if (!conversation.capabilities.live) {
      return;
    }
    conversation.send(this.sessionsOutput());
    for (const channel of this.#unavailable) {
      conversation.send({ type: "notice", text: unavailableText(channel) });
    }
  }

  // A channel that is down shows a notice in every live conversation, now and on connect.
  channelStatus(channel: string, available: boolean): void {
    if (this.#unavailable.has(channel) === !available) {
      return;
    }
    if (available) {
      this.#unavailable.delete(channel);
    } else {
      this.#unavailable.add(channel);
    }
    const text = available ? `${channel} is connected again.` : unavailableText(channel);
    this.#send({ text, to: "live" });
  }

  disconnect(id: string): void {
    this.#conversations.delete(id);
    this.#following.delete(id);
  }

  // A live conversation follows one session at a time: it gets what the hub holds of its
  // activity now, then each batch as it arrives.
  follow(conversation: Conversation, sessionId: string | null): void {
    if (
      !conversation.capabilities.live ||
      sessionId === null ||
      !this.registry.sessions.has(sessionId)
    ) {
      this.#following.delete(conversation.id);
      return;
    }
    this.#following.set(conversation.id, sessionId);
    conversation.send({
      type: "activity",
      reset: true,
      activity: this.#activity.snapshot(sessionId),
    });
  }

  receive(conversation: Conversation, message: Inbound): void {
    this.#lastActive = conversation.id;
    const [voice, ...more] = message.attachments.filter((a) => a.kind === "voice");
    const others = message.attachments.length - (voice ? 1 : 0) - more.length;
    if (others > 0 || more.length > 0) {
      const text = voice
        ? "Only the voice message is read: the hub takes text and one voice message."
        : "Attachments are not read: the hub takes text.";
      conversation.send({ type: "notice", text });
    }
    if (voice && !this.#voice) {
      conversation.send({ type: "notice", text: VOICE_OFF });
    }
    const heard = this.#voice ? voice : undefined;
    if (message.text.trim() === "" && !heard) {
      return;
    }
    this.#queue.push(
      heard
        ? { conversation, text: message.text, voice: heard }
        : { conversation, text: message.text },
    );
    if (this.#busy) {
      conversation.send({ type: "queued", position: this.#queue.length });
      return;
    }
    void this.#drain();
  }

  #givePlace(conversation: Conversation | null | undefined, session: SessionRecord): void {
    const place = conversation?.openSession?.({
      sessionId: session.sessionId,
      label: session.label,
      cwd: session.cwd,
      worker: session.worker,
    });
    if (place) {
      this.#sessionConversations.set(session.sessionId, place);
    }
  }

  resumeSession(sessionId: string, place: Conversation): boolean {
    const session = this.registry.sessions.get(sessionId);
    if (!session || ENDED.has(session.status)) {
      return false;
    }
    this.#sessionConversations.set(sessionId, place);
    return true;
  }

  sendToSession(
    conversation: Conversation,
    sessionId: string,
    text: string,
    delivery?: Delivery,
  ): void {
    if (text.trim() === "") {
      return;
    }
    const result = this.registry.sendToSession(sessionId, text, delivery);
    if (!result.ok) {
      conversation.send({ type: "error", text: result.error });
      return;
    }
    log.info("session.send", { sessionId, channel: conversation.channel, delivery });
    if (conversation.turnMark && this.#activity.mark(sessionId, conversation.turnMark, delivery)) {
      this.#scheduleSessions();
      this.#toFollowers(sessionId, { ...this.#activity.snapshot(sessionId), events: [] });
    }
  }

  idle(): Promise<void> {
    return this.#idle;
  }

  workerEvent(worker: string, event: WorkerEvent): void {
    if (event.type === "session.activity") {
      this.#relayActivity(worker, event.body);
      return;
    }
    const session = this.registry.apply(worker, event);
    if (!session) {
      log.debug("worker.event.unmatched", { worker, type: event.type });
      return;
    }
    switch (event.type) {
      case "session.finished":
        this.#notify(`Session ${sessionName(session)} on ${worker} finished.`, {
          sessionId: session.sessionId,
          result: event.body.excerpt,
        });
        this.#pending.push(untrusted(`session ${session.sessionId} result`, event.body.excerpt));
        break;
      case "session.interrupted":
        this.#notify(
          `Session ${sessionName(session)} on ${worker} was interrupted: ${event.body.reason}.`,
          { sessionId: session.sessionId },
        );
        this.#pending.push(
          untrusted(`session ${session.sessionId} interrupted`, event.body.reason),
        );
        break;
      case "session.error":
        this.#notify(`Session ${sessionName(session)} on ${worker} failed: ${event.body.message}`, {
          sessionId: session.sessionId,
        });
        this.#pending.push(untrusted(`session ${session.sessionId} error`, event.body.message));
        break;
      default:
        break;
    }
  }

  // A turn or a context moves with every batch: one list per interval, not one per batch.
  #scheduleSessions(): void {
    if (this.#sessionsTimer !== undefined) {
      return;
    }
    this.#sessionsTimer = setTimeout(() => {
      this.#sessionsTimer = undefined;
      this.#toLive(this.sessionsOutput());
    }, this.#sessionsEveryMs);
    this.#sessionsTimer.unref?.();
  }

  // Activity is session output: it goes to the conversations following the session, never
  // into a turn's prompt.
  #relayActivity(worker: string, body: WorkerEvent<"session.activity">["body"]): void {
    if (this.registry.sessions.get(body.sessionId)?.worker !== worker) {
      log.debug("worker.activity.unmatched", { worker, sessionId: body.sessionId });
      return;
    }
    const before = this.#activity.snapshot(body.sessionId);
    const activity = this.#activity.apply(body);
    const after = this.#activity.snapshot(body.sessionId);
    if (!sameJson(before.turn, after.turn) || !sameJson(before.context, after.context)) {
      this.#scheduleSessions();
    }
    this.#toFollowers(body.sessionId, activity);
  }

  #toFollowers(sessionId: string, activity: ClientActivity): void {
    for (const [id, followed] of this.#following) {
      if (followed === sessionId) {
        this.#conversations.get(id)?.send({ type: "activity", reset: false, activity });
      }
    }
  }

  #last(): Conversation | undefined {
    return this.#lastActive ? this.#conversations.get(this.#lastActive) : undefined;
  }

  // A one-line notice from the hub's code, never from the LLM.
  announce(text: string): void {
    this.#notify(text);
  }

  // A notice to every conversation, for what the owner must see wherever they are looking.
  alert(text: string): void {
    this.#send({ text, to: "all" });
  }

  #notify(text: string, session?: { sessionId: string; result?: string }): void {
    this.#send({ text, to: "last", ...session });
  }

  #send({ text, to, sessionId, result }: Notice): void {
    const own = sessionId === undefined ? undefined : this.#sessionConversations.get(sessionId);
    if (own) {
      own.send({ type: "notice", text });
      if (result !== undefined && result.trim() !== "") {
        own.send({ type: "reply", text: result });
      }
      log.info("notice", { text, conversations: 1, sessionId });
      return;
    }
    const last = this.#last();
    const targets =
      to === "last" && last
        ? [last]
        : [...this.#conversations.values()].filter((c) => to !== "live" || c.capabilities.live);
    for (const conversation of targets) {
      conversation.send({ type: "notice", text });
    }
    if (to === "all") {
      log.warning("alert", { text, conversations: targets.length });
    } else {
      log.info("notice", { text, conversations: targets.length });
    }
  }

  #compose(text: string): string {
    const parts = [`<state>\n${this.registry.describe()}\n</state>`];
    if (this.#pending.length > 0) {
      parts.push(...this.#pending.splice(0));
    }
    parts.push(text);
    return parts.join("\n\n");
  }

  async #drain(): Promise<void> {
    this.#busy = true;
    this.#idle = new Promise((resolve) => {
      this.#markIdle = resolve;
    });
    try {
      for (;;) {
        const next = this.#queue.shift();
        if (!next) {
          break;
        }
        const turn = next.voice ? await this.#hear(next, next.voice) : next;
        if (!turn) {
          continue;
        }
        await this.#turn(turn);
      }
    } finally {
      this.#busy = false;
      this.#markIdle();
    }
  }

  // The transcript joins what the owner typed beside it, marked, and becomes the turn's text;
  // a voice message that cannot be heard leaves the typed text alone.
  async #hear(turn: Turn, voice: Attachment): Promise<Turn | null> {
    if (!this.#voice) {
      return null;
    }
    const heard = await this.#voice.hear(voice);
    const typed = turn.text.trim();
    if (!heard.ok) {
      turn.conversation.send({ type: "error", text: heard.error });
      if (typed === "") {
        return null;
      }
      return { conversation: turn.conversation, text: turn.text };
    }
    const text = `${typed === "" ? "" : `${typed}\n\n`}${TRANSCRIBED} ${heard.text}`;
    turn.conversation.send({ type: "notice", text: `Heard: ${heard.text}` });
    return { ...turn, text };
  }

  // Undefined when the speech API failed, null when the reply has nothing to say aloud.
  async #speak(reply: string): Promise<OutboundFile | null | undefined> {
    try {
      return (await this.#voice?.speak(reply)) ?? null;
    } catch (error) {
      log.warning("voice.speak.failed", { error });
      return undefined;
    }
  }

  async #turn(turn: Turn): Promise<void> {
    const started = performance.now();
    this.#turnConversation = turn.conversation;
    try {
      const reply = await this.#agent.ask(this.#compose(turn.text));
      const spoken = turn.voice ? await this.#speak(reply) : null;
      turn.conversation.send({
        type: "reply",
        text: reply,
        ...(spoken ? { files: [spoken] } : {}),
      });
      if (spoken === undefined) {
        turn.conversation.send({
          type: "notice",
          text: "The reply could not be spoken: it is sent as text only.",
        });
      }
      log.info("turn.done", {
        conversation: turn.conversation.id,
        ms: Math.round(performance.now() - started),
      });
    } catch (error) {
      log.error("turn.failed", { conversation: turn.conversation.id, error });
      turn.conversation.send({ type: "error", text: "The hub could not answer this message." });
    } finally {
      this.#turnConversation = null;
    }
  }
}
