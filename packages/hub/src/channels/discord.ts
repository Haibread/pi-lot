import { setTimeout as sleep } from "node:timers/promises";
import type {
  ApprovalAnswer,
  ApprovalOutcome,
  ClientApproval,
  Proposal,
  ProposalAnswer,
  ProposalOutcome,
} from "@pi-lot/protocol";
import {
  type Attachment,
  approvalChoices,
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

// Discord's own limits: five rows of five buttons, 80 characters a label, 100 an id.
const MAX_BUTTONS = 25;
const MAX_LABEL = 80;
const MAX_CUSTOM_ID = 100;

export interface DiscordButton {
  id: string;
  label: string;
  style: "primary" | "secondary" | "danger";
  // A link button opens this address; Discord sends no click for it.
  url?: string;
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
  edit: (channelId: string, messageId: string, message: DiscordOutgoing) => Promise<void>;
  // Starts a thread in a server channel and returns its id.
  createThread: (channelId: string, name: string) => Promise<string>;
}

interface ShownApproval {
  channelId: string;
  content: string;
  messageId: Promise<string | null>;
}

const OUTCOMES: Record<ApprovalOutcome, string> = {
  approved: "Approved",
  denied: "Denied",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
  superseded: "Asked again",
};

const PROPOSAL_OUTCOMES: Record<ProposalOutcome, string> = {
  applied: "Applied",
  failed: "Not applied",
  stale: "No longer applies: the hub proposes it again if asked",
  superseded: "Dropped for newer proposals",
};

const outcomeLine = (outcome: ApprovalOutcome) => `\n**${OUTCOMES[outcome]}**`;
const proposalOutcomeLine = (outcome: ProposalOutcome) => `\n**${PROPOSAL_OUTCOMES[outcome]}**`;

// The edit that shows the outcome appends a line: an approval message keeps room for it, and
// so does a proposal's.
const OUTCOME_ROOM = Math.max(
  ...Object.keys(OUTCOMES).map((outcome) => outcomeLine(outcome as ApprovalOutcome).length),
);
const PROPOSAL_OUTCOME_ROOM = Math.max(
  ...Object.keys(PROPOSAL_OUTCOMES).map(
    (outcome) => proposalOutcomeLine(outcome as ProposalOutcome).length,
  ),
);

// Button ids carry the command hash, so a button only ever answers the command it showed.
const DECISIONS = { approve: "y", deny: "n" } as const;
const SCOPES = { once: "o", session: "s", always: "a" } as const;

export function approvalButtonId(
  answer: Pick<ApprovalAnswer, "requestId" | "decision" | "scope" | "commandHash">,
): string {
  return `a:${answer.requestId}:${DECISIONS[answer.decision]}${SCOPES[answer.scope]}:${answer.commandHash}`;
}

function parseApprovalButtonId(customId: string): ApprovalAnswer | null {
  const match = /^a:(.+):([yn])([osa]):([0-9a-f]{64})$/.exec(customId);
  if (!match?.[1] || !match[2] || !match[3] || !match[4]) {
    return null;
  }
  const decision = (Object.keys(DECISIONS) as ApprovalAnswer["decision"][]).find(
    (key) => DECISIONS[key] === match[2],
  );
  const scope = (Object.keys(SCOPES) as ApprovalAnswer["scope"][]).find(
    (key) => SCOPES[key] === match[3],
  );
  if (!decision || !scope) {
    return null;
  }
  return { requestId: match[1], decision, scope, commandHash: match[4] };
}

// A proposal's button carries its hash, so a click only ever applies the diff it showed.
export function proposalButtonId(answer: ProposalAnswer): string {
  return `p:${answer.id}:${answer.hash}`;
}

function parseProposalButtonId(customId: string): ProposalAnswer | null {
  const match = /^p:([0-9a-f]{6}):([0-9a-f]{64})$/.exec(customId);
  return match?.[1] && match[2] ? { id: match[1], hash: match[2] } : null;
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

// An approval is never cut: one that does not fit a Discord message, with room left for its
// outcome, is answered in the web interface instead.
export function approvalMessage(approval: ClientApproval): DiscordOutgoing {
  const header = "**Approval request** · not session output";
  const where = `${escapeMarkdown(approval.sessionId)} on ${escapeMarkdown(approval.workstation)}, in ${escapeMarkdown(approval.cwd)}`;
  const rule = escapeMarkdown(approval.rule.description);
  const content = [
    header,
    `${where}, wants to run:`,
    "```",
    approval.command,
    "```",
    `Rule: ${rule} · request ${escapeMarkdown(approval.requestId)}`,
  ].join("\n");
  const buttons = approvalChoices(approval).map(
    (choice): DiscordButton => ({
      id: approvalButtonId({
        requestId: approval.requestId,
        decision: choice.decision,
        scope: choice.scope,
        commandHash: approval.commandHash,
      }),
      label: choice.label.slice(0, MAX_LABEL),
      style: choice.decision === "deny" ? "secondary" : "danger",
    }),
  );
  const fits =
    content.length + OUTCOME_ROOM <= DISCORD_CAPABILITIES.maxLength &&
    !approval.command.includes("```") &&
    buttons.every((button) => button.id.length <= MAX_CUSTOM_ID);
  if (!fits) {
    return text(
      `${header}\n${where}, wants to run a command too long to show here (rule: ${rule}). Answer it in the web interface.`,
    );
  }
  return { content, buttons, files: [] };
}

// The diff whole, or no button: what a click applies is never cut from view. A proposal of
// class `passkey` gets a link to the web, where the passkey confirms it, and no Apply.
export function proposalMessage(proposal: Proposal, publicUrl?: string): DiscordOutgoing {
  const header = `**Proposed change** · ${proposal.id}`;
  const summary = escapeMarkdown(proposal.summary);
  const web = publicUrl === undefined ? undefined : `${publicUrl}/#proposal/${proposal.id}`;
  const link: DiscordButton[] =
    web === undefined
      ? []
      : [{ id: "", label: "Open in the web interface", style: "secondary", url: web }];
  const passkey = proposal.class === "passkey";
  const content = [
    header,
    proposal.file === null ? summary : `${summary} (${escapeMarkdown(proposal.file)})`,
    "```diff",
    proposal.diff,
    "```",
    ...(passkey
      ? [
          "This widens what agents can do:",
          ...proposal.widens.map((line) => `- ${escapeMarkdown(line)}`),
          "Confirm it with your passkey in the web interface.",
        ]
      : ["**Apply** makes exactly this change."]),
  ].join("\n");
  if (
    content.length + PROPOSAL_OUTCOME_ROOM > DISCORD_CAPABILITIES.maxLength ||
    proposal.diff.includes("```")
  ) {
    return {
      ...text(
        `${header}\n${summary}\nIts diff is too long to show here: apply it in the web interface.`,
      ),
      buttons: link,
    };
  }
  if (passkey) {
    return { content, buttons: link, files: [] };
  }
  return {
    content,
    buttons: [{ id: proposalButtonId(proposal), label: "Apply", style: "danger" }],
    files: [],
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
  #approvals = new Map<string, ShownApproval[]>();
  #proposals = new Map<string, ShownApproval[]>();
  #publicUrl: string | undefined;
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
    // Where a proposal that takes a passkey is confirmed.
    publicUrl?: string;
  }) {
    this.#publicUrl = options.publicUrl;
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
    const proposal = parseProposalButtonId(click.customId);
    if (proposal) {
      this.#hub.applyProposal(conversation, proposal);
      return;
    }
    const answer = parseApprovalButtonId(click.customId);
    if (!answer) {
      log.warning("discord.click.unknown", { customId: click.customId });
      return;
    }
    this.#hub.answerApproval(conversation, answer);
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
      case "approval": {
        const message = approvalMessage(output.approval);
        const shown = this.#approvals.get(output.approval.requestId) ?? [];
        shown.push({
          channelId,
          content: message.content,
          messageId: this.#post(channelId, message),
        });
        this.#approvals.set(output.approval.requestId, shown);
        break;
      }
      case "approval.resolved":
        this.#resolved(this.#approvals, channelId, output.requestId, outcomeLine(output.outcome));
        break;
      case "proposals":
        for (const proposal of output.proposals) {
          const shown = this.#proposals.get(proposal.id) ?? [];
          if (shown.some((message) => message.channelId === channelId)) {
            continue;
          }
          const message = proposalMessage(proposal, this.#publicUrl);
          shown.push({
            channelId,
            content: message.content,
            messageId: this.#post(channelId, message),
          });
          this.#proposals.set(proposal.id, shown);
        }
        break;
      case "proposal.resolved":
        this.#resolved(this.#proposals, channelId, output.id, proposalOutcomeLine(output.outcome));
        break;
      case "sessions":
      case "budget":
      case "history":
      case "waiting":
      case "policies":
      case "activity":
        break;
    }
  }

  #resolved(
    messages: Map<string, ShownApproval[]>,
    channelId: string,
    id: string,
    line: string,
  ): void {
    const shown = messages.get(id) ?? [];
    const here = shown.filter((message) => message.channelId === channelId);
    const rest = shown.filter((message) => message.channelId !== channelId);
    if (rest.length > 0) {
      messages.set(id, rest);
    } else {
      messages.delete(id);
    }
    for (const message of here) {
      this.#inOrder(channelId, async () => {
        const messageId = await message.messageId;
        if (messageId) {
          await this.#gateway.edit(channelId, messageId, {
            content: `${message.content}${line}`,
            buttons: [],
            files: [],
          });
        }
      });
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
