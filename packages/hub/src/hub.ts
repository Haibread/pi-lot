import type {
  ApprovalAnswer,
  ApprovalOutcome,
  ApprovalRequest,
  ApprovalRevoke,
  ClientActivity,
  Delivery,
  Feedback,
  HistoryEntry,
  PolicyApproval,
  Proposal,
  ProposalAnswer,
  WorkerEvent,
} from "@pi-lot/protocol";
import type { QueueLevel } from "@pi-lot/protocol/link";
import { ActivityLog } from "./activity.ts";
import type { Agent } from "./agent.ts";
import type { Archive, ResultKind } from "./archive.ts";
import type { Backup } from "./backup.ts";
import type { Budget } from "./budget.ts";
import type {
  Attachment,
  ChannelHub,
  Conversation,
  Inbound,
  OutboundFile,
  Output,
} from "./channel.ts";
import {
  DEFAULT_ROTATION,
  describeReason,
  EXCHANGES_LIMIT,
  handOver,
  NEW_COMMAND,
  type Rotation,
  type RotationReason,
} from "./handover.ts";
import { log } from "./log.ts";
import type { Memory, MemoryEvent } from "./memory.ts";
import { POLICY_FILE, Policies, type PolicyFile } from "./policy.ts";
import {
  type ChangeJournal,
  type PendingProposal,
  type ProposalEvent,
  type ProposalResult,
  Proposals,
} from "./proposals.ts";
import { ENDED, type Registry, type SessionRecord } from "./registry.ts";
import { parseDesignation, type Router } from "./routing.ts";
import type { Project } from "./settings.ts";
import { ACCEPTED_RULES_FILE, loadRules, loadSettings } from "./settings.ts";
import { untrusted } from "./untrusted.ts";
import { TRANSCRIBED, type Voice } from "./voice.ts";
import { type WaitingRequest, type WaitingRequests, waitingTitle } from "./waiting.ts";

interface Turn {
  conversation: Conversation;
  text: string;
  // Heard in the queue, so the owner's messages keep their order; the reply is spoken too.
  voice?: Attachment;
  // The owner's click on a proposal, applied in the queue like `/reload`.
  apply?: ProposalAnswer;
}

export const VOICE_OFF = "Voice messages are off: the hub has no speech API key.";

export const RELOAD_COMMAND = "/reload";

// A notice kept for the end of quiet hours, and who it goes to when they end.
interface HeldNotice {
  text: string;
  to: "last" | "live" | "all";
  // A session's notice goes to its own conversation when it has one.
  sessionId?: string;
  // The session's result, shown after the notice in that conversation.
  result?: string;
}

// What a newly connected live conversation is shown of the earlier exchange.
export const HISTORY_ON_CONNECT = 200;

const HOUR_MS = 3_600_000;

// The conversation the hub keeps: the owner's messages, the hub's replies and its notices, each
// with the channel it came from (null for a notice the hub raised itself).
export interface ConversationHistory {
  append(entry: HistoryEntry): number;
  rate(id: number, feedback: Feedback | null, at: number): boolean;
  feedbackSince(since: number): { up: number; down: number };
  recent(limit: number): HistoryEntry[];
  between(from: number, to: number): HistoryEntry[];
}

const SESSIONS_EVERY_MS = 1000;

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// `/rule accept <id>` or `/rule reject <id>`: the owner's answer to a proposed rule, read by
// code. The LLM's tool only proposes; nothing else writes RULES.md.
const RULE_COMMAND = /^\/rule(?:\s+(accept|reject)\s+([0-9a-f]{6}))?\s*$/i;

interface PendingApproval {
  request: ApprovalRequest;
  worker: string;
  shownIn: Set<string>;
}

function unavailableText(channel: string): string {
  return `${channel} is unavailable: replies and approvals do not reach it until it reconnects.`;
}

function sessionName(session: SessionRecord): string {
  return session.label ? `"${session.label}" (${session.sessionId})` : session.sessionId;
}

function either(workstations: string[]): string {
  return workstations.join(" or ");
}

// The rule in full, every line quoted: the owner accepts exactly what this shows.
export function proposalNotice(id: string, text: string): string {
  const quoted = text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return `The hub proposes a rule (${id}):\n${quoted}\nSend "/rule accept ${id}" to add it, or "/rule reject ${id}".`;
}

function memoryNotice(event: MemoryEvent): string {
  if (event.type === "note") {
    const name = event.project === null ? "its own note" : `the note on ${event.project}`;
    return `The hub changed ${name} (commit ${event.commit}).`;
  }
  return proposalNotice(event.id, event.text);
}

function policyText(policyFile: string | null, version: string | null): string {
  if (policyFile === null) {
    return "the built-in policy";
  }
  return version === null ? `${POLICY_FILE}, not committed` : `${POLICY_FILE} at ${version}`;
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
  readonly router: Router;
  readonly budget: Budget;
  readonly waiting: WaitingRequests;
  readonly backup: Backup | undefined;
  readonly policies: Policies;
  readonly proposals: Proposals;
  #agent: Agent;
  #memory: Memory;
  #configFile: string | undefined;
  #conversations = new Map<string, Conversation>();
  #lastActive: string | null = null;
  #queue: Turn[] = [];
  #busy = false;
  #pending: string[] = [];
  #approvals = new Map<string, PendingApproval>();
  // The conversations each pending proposal was shown in, by proposal id.
  #proposalsShown = new Map<string, Set<string>>();
  #publicUrl: string | undefined;
  #idle: Promise<void> = Promise.resolve();
  #markIdle: () => void = () => {};
  #sessionsDirty = false;
  #sessionsTimer: ReturnType<typeof setTimeout> | undefined;
  #sessionsEveryMs: number;
  #unavailable = new Set<string>();
  #held: HeldNotice[] = [];
  #quietShown = false;
  #history: ConversationHistory | undefined;
  #archive: Archive | undefined;
  #activity = new ActivityLog();
  // The session each live conversation shows, by conversation id.
  #following = new Map<string, string>();
  // The conversation each session has of its own, by session id, and the one whose turn is
  // running: a session started in that turn is given a place by it.
  #sessionConversations = new Map<string, Conversation>();
  #turnConversation: Conversation | null = null;
  #rotation: Rotation;
  #rotateFor: RotationReason | null = null;
  #handOver: string | null = null;
  #now: () => number;
  #voice: Voice | undefined;
  // Only the owner's messages count as activity, never a workstation's events.
  #lastMessageAt: number;

  constructor(options: {
    router: Router;
    agent: Agent;
    memory: Memory;
    configFile?: string;
    history?: ConversationHistory;
    sessionsEveryMs?: number;
    archive?: Archive;
    rotation?: Rotation;
    backup?: Backup;
    voice?: Voice;
    policy?: { file: PolicyFile; projects: readonly Project[]; version: string | null };
    proposals?: Proposals;
    journal?: ChangeJournal;
    // Where a proposal that takes a passkey is confirmed.
    publicUrl?: string;
    now?: () => number;
  }) {
    this.#now = options.now ?? Date.now;
    this.#voice = options.voice;
    this.#lastMessageAt = this.#now();
    this.#rotation = options.rotation ?? DEFAULT_ROTATION;
    this.#sessionsEveryMs = options.sessionsEveryMs ?? SESSIONS_EVERY_MS;
    options.router.started = (session) => this.#givePlace(this.#turnConversation, session);
    options.router.queued = (request) => this.#queued(request);
    this.#history = options.history;
    this.#archive = options.archive;
    this.router = options.router;
    this.registry = options.router.registry;
    this.budget = options.router.budget;
    this.waiting = options.router.waiting;
    this.waiting.onChange(() => this.#toLive(this.waitingOutput()));
    this.backup = options.backup;
    this.policies = new Policies({ registry: this.registry, alert: (text) => this.alert(text) });
    this.policies.onChange(() => this.#toLive(this.policiesOutput()));
    if (options.policy) {
      this.policies.configure(options.policy.file, options.policy.projects, options.policy.version);
    }
    this.#agent = options.agent;
    this.#memory = options.memory;
    this.#configFile = options.configFile;
    this.#publicUrl = options.publicUrl;
    this.proposals =
      options.proposals ??
      new Proposals({
        configFile: options.configFile,
        memoryDir: options.memory.dir,
        registry: this.registry,
        waiting: this.waiting,
        ...(options.journal ? { journal: options.journal } : {}),
      });
    this.proposals.onChange((event) => this.#proposalEvent(event));
    // A restart starts a new session too: it gets the last exchanges the archive kept.
    const kept = this.#history?.recent(1) ?? [];
    if (kept.length > 0) {
      this.#handOver = this.#buildHandOver({ kind: "restart" }, null);
    }
    this.registry.onSpend((delta) => this.budget.record(delta));
    // Notes and proposals come from a turn the owner started: they show with its reply, quiet
    // hours or not.
    this.#memory.onChange((event) => this.#send({ text: memoryNotice(event), to: "last" }));
    // A worker's hello saves every session it reports: one list per tick, not one per session.
    this.registry.onChange(() => {
      if (this.#sessionsDirty) {
        return;
      }
      this.#sessionsDirty = true;
      queueMicrotask(() => {
        this.#sessionsDirty = false;
        // A workstation back or a session settled can let a waiting request start.
        this.checkWaiting();
        this.#toLive(this.sessionsOutput());
        this.#toLive(this.#budgetOutput());
      });
    });
  }

  sessionsOutput(): Output {
    return {
      type: "sessions",
      sessions: [...this.registry.sessions.values()].map((s) => {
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
      }),
    };
  }

  policiesOutput(): Output {
    return { type: "policies", changes: this.policies.pending() };
  }

  // The owner's click on a loosening, from a browser that confirmed with a passkey: the same
  // path as an approval answer, past the LLM.
  approvePolicy(conversation: Conversation, workstation: string, approval: PolicyApproval): void {
    const result = this.policies.approve(workstation, approval);
    if (!result.ok) {
      conversation.send({ type: "error", text: result.error });
    }
  }

  proposalsOutput(): Output {
    return { type: "proposals", proposals: this.proposals.list() };
  }

  // A proposal comes from a turn: it shows in the conversation of that turn and in every live
  // one, like an approval.
  #proposalEvent(event: ProposalEvent): void {
    if (event.type === "proposed") {
      const { proposal } = event;
      const shown = new Set<string>();
      this.#proposalsShown.set(proposal.id, shown);
      this.#record(
        "notice",
        null,
        `The hub proposes a change (${proposal.id}): ${proposal.summary}`,
      );
      const origin = this.#turnConversation ?? this.#last();
      for (const conversation of this.#conversations.values()) {
        if (conversation.capabilities.live || conversation === origin) {
          shown.add(conversation.id);
          conversation.send(this.proposalsOutput());
        }
      }
      return;
    }
    const shown = this.#proposalsShown.get(event.id) ?? new Set();
    this.#proposalsShown.delete(event.id);
    for (const id of shown) {
      this.#conversations
        .get(id)
        ?.send({ type: "proposal.resolved", id: event.id, outcome: event.outcome });
    }
    this.#toLive(this.proposalsOutput());
  }

  // The owner's click on a proposal, by the hash of what they were shown: the change is applied
  // by code, in the turn queue. A proposal of class `passkey` takes `confirm`, the fresh passkey
  // assertion only a signed-in browser makes; no other channel passes one.
  applyProposal(conversation: Conversation, answer: ProposalAnswer, confirm?: () => boolean): void {
    const pending = this.proposals.get(answer.id);
    if (!pending || pending.proposal.hash !== answer.hash) {
      const checked = this.proposals.check(answer);
      conversation.send({ type: "error", text: checked.ok ? "Unknown proposal." : checked.error });
      return;
    }
    if (pending.proposal.class === "passkey" && !confirm?.()) {
      const where =
        this.#publicUrl === undefined
          ? "in the web interface"
          : `on the web: ${this.#publicUrl}/#proposal/${answer.id}`;
      conversation.send({ type: "error", text: `Confirm with your passkey ${where}` });
      return;
    }
    this.#queue.push({ conversation, text: "", apply: answer });
    if (!this.#busy) {
      void this.#drain();
    }
  }

  async #apply(conversation: Conversation, answer: ProposalAnswer): Promise<void> {
    const checked = this.proposals.check(answer);
    if (!checked.ok) {
      conversation.send({ type: "error", text: checked.error });
      return;
    }
    const pending = checked.value;
    const { proposal } = pending;
    const { change } = proposal;
    let applied: boolean;
    if (pending.path !== null) {
      applied = await this.#applyFile(conversation, pending);
    } else if (change.kind === "grant.revoke") {
      applied = this.revokeGrant(conversation, change.workstation, {
        ruleId: change.ruleId,
        sessionId: change.sessionId,
      });
    } else if (change.kind === "waiting.cancel") {
      applied = this.cancelWaiting(conversation, change.id);
    } else if (change.kind === "waiting.restore") {
      const restored = this.waiting.restore(change.request);
      if (!restored.ok) {
        conversation.send({
          type: "error",
          text: `Could not put the request back: ${restored.error}.`,
        });
      }
      applied = restored.ok;
    } else {
      const done = this.#applyCredential(conversation, proposal);
      if (!done.ok) {
        conversation.send({ type: "error", text: `Could not apply it: ${done.error}.` });
      }
      applied = done.ok;
    }
    if (!applied) {
      this.proposals.failed(proposal.id);
      return;
    }
    const number = this.proposals.applied(pending, conversation.channel);
    const text = `Applied proposal ${proposal.id}${number === null ? "" : ` as change #${number}`}: ${proposal.summary}`;
    this.#record("notice", null, text);
    conversation.send({ type: "notice", text });
    this.#pending.push(`The user applied proposal ${proposal.id}: ${proposal.summary}`);
  }

  #applyCredential(conversation: Conversation, proposal: Proposal): ProposalResult<null> {
    const { change } = proposal;
    const credentials = this.proposals.credentials;
    if (credentials === null) {
      return { ok: false, error: "this hub cannot change its credentials" };
    }
    switch (change.kind) {
      case "workstation.accept":
        return credentials.acceptWorkstation(change.code);
      case "terminal.create":
        return credentials.createTerminal(conversation.id, proposal.id, change.name);
      case "passkey.remove":
        return credentials.removePasskey(change.id);
      default:
        return { ok: false, error: `a ${change.kind} is not applied from a proposal` };
    }
  }

  // The file is written, committed when it lives in the memory directory, then reloaded; a
  // reload that fails puts the previous content back.
  async #applyFile(conversation: Conversation, pending: PendingProposal): Promise<boolean> {
    const { id } = pending.proposal;
    const file = pending.proposal.file ?? "the file";
    await this.#memory.recordOwnerChanges().catch((error: unknown) => {
      log.error("memory.owner_changes.failed", { error });
    });
    try {
      this.proposals.write(pending);
    } catch (error) {
      log.error("proposal.write.failed", { id, error });
      conversation.send({
        type: "error",
        text: `Could not write ${file}: ${(error as Error).message}`,
      });
      return false;
    }
    await this.#memory
      .recordChange(`apply the owner's change to ${file} (proposal ${id})`)
      .catch((error: unknown) => log.error("memory.change.failed", { id, error }));
    // The owner confirmed this change with a passkey: what it loosens, as shown, applies too.
    const approved = pending.proposal.class === "passkey" ? pending.proposal.policies : [];
    if (await this.#reload(conversation, approved)) {
      return true;
    }
    this.proposals.restore(pending);
    await this.#memory
      .recordChange(`restore ${file}: proposal ${id} did not load`)
      .catch((error: unknown) => log.error("memory.change.failed", { id, error }));
    return false;
  }

  waitingOutput(): Output {
    return { type: "waiting", requests: this.waiting.summaries() };
  }

  #toLive(output: Output): void {
    for (const conversation of this.#conversations.values()) {
      if (conversation.capabilities.live) {
        conversation.send(output);
      }
    }
  }

  #budgetOutput(): Output {
    this.#quietShown = this.budget.quiet();
    return { type: "budget", budget: this.budget.status() };
  }

  connect(conversation: Conversation): void {
    this.#conversations.set(conversation.id, conversation);
    if (!conversation.capabilities.live) {
      return;
    }
    conversation.send(this.sessionsOutput());
    conversation.send(this.waitingOutput());
    conversation.send(this.policiesOutput());
    conversation.send(this.proposalsOutput());
    for (const proposal of this.proposals.list()) {
      this.#proposalsShown.get(proposal.id)?.add(conversation.id);
    }
    conversation.send(this.#budgetOutput());
    if (this.#history) {
      conversation.send({ type: "history", entries: this.#history.recent(HISTORY_ON_CONNECT) });
    }
    for (const channel of this.#unavailable) {
      conversation.send({ type: "notice", text: unavailableText(channel) });
    }
    for (const pending of this.#approvals.values()) {
      this.#showApproval(conversation, pending);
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
    this.#deliver({ text, to: "live" });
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
    for (const pending of this.#approvals.values()) {
      if (!pending.shownIn.has(conversation.id)) {
        this.#showApproval(conversation, pending);
      }
    }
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
    this.#lastMessageAt = this.#now();
    if (heard) {
      this.#queue.push({ conversation, text: message.text, voice: heard });
    } else {
      this.#record("user", message.channel, message.text);
      this.#queue.push({ conversation, text: message.text });
    }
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

  // The request comes from the turn the owner started: its notice is never held.
  #queued(request: WaitingRequest): void {
    log.info("waiting.added", { id: request.id, workstations: request.workstations });
    const back = request.workstations.length === 1 ? "it is" : "one of them is";
    this.#send({
      text: `Waiting for ${either(request.workstations)}: ${waitingTitle(request)} starts when ${back} back, or is dropped after ${this.waiting.hours} h.`,
      to: "last",
    });
  }

  // Called on a timer and whenever a workstation or a session changes: drops the requests that
  // waited too long, and starts the others whose workstation is back, under the limits and the
  // budget of the moment.
  checkWaiting(): void {
    for (const request of this.waiting.expired()) {
      this.waiting.remove(request.id);
      log.info("waiting.expired", { id: request.id });
      this.#pending.push(`Waiting request ${request.id} expired.`);
      this.#notify(
        `Dropped the waiting request ${waitingTitle(request)}: ${either(request.workstations)} did not come back within ${this.waiting.hours} h.`,
      );
    }
    for (const request of this.waiting.list()) {
      const launch = this.router.launch(request);
      switch (launch.kind) {
        case "offline":
          this.waiting.hold(request.id, null);
          break;
        case "held":
          if (this.waiting.hold(request.id, launch.reason)) {
            log.info("waiting.held", { id: request.id, reason: launch.reason });
            this.#notify(
              `${launch.workstation} is back, but ${waitingTitle(request)} does not start yet: ${launch.reason}.`,
            );
          }
          break;
        case "failed":
          this.waiting.remove(request.id);
          log.warning("waiting.failed", { id: request.id, error: launch.error });
          this.#pending.push(`Waiting request ${request.id} could not start: ${launch.error}.`);
          this.#notify(
            `The waiting request ${waitingTitle(request)} could not start: ${launch.error}.`,
          );
          break;
        case "started": {
          const { session } = launch;
          this.waiting.remove(request.id);
          log.info("waiting.started", { id: request.id, sessionId: session.sessionId });
          const asked =
            request.conversation === null
              ? undefined
              : this.#conversations.get(request.conversation);
          this.#givePlace(asked, session);
          this.#pending.push(
            `Waiting request ${request.id} started as session ${session.sessionId} on ${session.worker}.`,
          );
          this.#notify(
            `${session.worker} is back: started ${sessionName(session)} for the waiting request ${request.id}.`,
            { sessionId: session.sessionId },
          );
          break;
        }
      }
    }
  }

  // From the owner's browser, past the LLM, like an approval answer.
  cancelWaiting(conversation: Conversation, id: string): boolean {
    const request = this.waiting.remove(id);
    if (!request) {
      conversation.send({ type: "error", text: `Request ${id} is no longer waiting.` });
      return false;
    }
    log.info("waiting.cancelled", { id, channel: conversation.channel });
    this.#pending.push(`The user cancelled waiting request ${id}.`);
    const text = `Cancelled the waiting request ${waitingTitle(request)}.`;
    this.#record("notice", null, text);
    conversation.send({ type: "notice", text });
    return true;
  }

  // Called on a timer: a session that has answered and then heard nothing from the owner for
  // the configured time is replaced, between turns.
  rotateIfIdle(): void {
    const hours = this.#rotation.idleHours;
    if (
      this.#busy ||
      this.#rotateFor !== null ||
      this.#agent.turns() === 0 ||
      this.#now() - this.#lastMessageAt < hours * HOUR_MS
    ) {
      return;
    }
    this.#rotateFor = { kind: "idle", hours };
    void this.#drain();
  }

  // Approval answers go from the channel straight to the workstation: the hub's LLM never
  // sees them and has no tool that could produce one.
  answerApproval(conversation: Conversation, answer: ApprovalAnswer): void {
    const pending = this.#approvals.get(answer.requestId);
    if (!pending) {
      conversation.send({
        type: "error",
        text: `Approval ${answer.requestId} is no longer pending.`,
      });
      return;
    }
    if (pending.request.commandHash !== answer.commandHash) {
      log.warning("approval.answer.hash_mismatch", { requestId: answer.requestId });
      conversation.send({
        type: "error",
        text: `Approval ${answer.requestId} does not match its command.`,
      });
      return;
    }
    const worker = this.registry.workers.get(pending.worker);
    if (!worker?.online) {
      conversation.send({
        type: "error",
        text: `${pending.worker} is offline; the approval waits.`,
      });
      return;
    }
    worker.send({ type: "approval.answer", body: answer });
    log.info("approval.answer.sent", {
      requestId: answer.requestId,
      worker: pending.worker,
      channel: conversation.channel,
      decision: answer.decision,
      scope: answer.scope,
    });
  }

  // A revocation takes the same path as an approval answer, past the LLM. It only hardens, so it
  // needs no confirmation, and it waits in the workstation's queue while that is offline.
  revokeGrant(conversation: Conversation, worker: string, revoke: ApprovalRevoke): boolean {
    const record = this.registry.workers.get(worker);
    const held = record?.grants.some(
      (grant) => grant.rule.id === revoke.ruleId && grant.sessionId === revoke.sessionId,
    );
    if (!record || !held) {
      conversation.send({ type: "error", text: `${worker} holds no such grant.` });
      return false;
    }
    if (!record.send({ type: "approval.revoke", body: revoke })) {
      conversation.send({
        type: "error",
        text: `${worker}'s queue is full: the grant stays until it drains.`,
      });
      return false;
    }
    log.info("approval.revoke.sent", {
      worker,
      rule: revoke.ruleId,
      sessionId: revoke.sessionId,
      channel: conversation.channel,
    });
    if (!record.online) {
      conversation.send({
        type: "notice",
        text: `${worker} is offline: the grant is revoked when it reconnects.`,
      });
    }
    return true;
  }

  workerEvent(worker: string, event: WorkerEvent): void {
    if (event.type === "policy.applied") {
      this.policies.reported(worker, event.body);
      return;
    }
    if (event.type === "policy.refused") {
      this.policies.refused(worker, event.body);
      return;
    }
    if (event.type === "approval.grants") {
      const record = this.registry.workers.get(worker);
      if (record) {
        record.grants = event.body.grants;
      }
      return;
    }
    if (event.type === "approval.requested") {
      this.#approvalRequested(worker, event.body);
      return;
    }
    if (event.type === "approval.resolved") {
      this.#approvalResolved(worker, event.body);
      return;
    }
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
        this.#archiveResult(session, "finished", event.body.excerpt);
        this.#notify(`Session ${sessionName(session)} on ${worker} finished.`, {
          sessionId: session.sessionId,
          result: event.body.excerpt,
        });
        this.#pending.push(untrusted(`session ${session.sessionId} result`, event.body.excerpt));
        break;
      case "session.interrupted":
        this.#archiveResult(session, "interrupted", event.body.reason);
        this.#notify(
          `Session ${sessionName(session)} on ${worker} was interrupted: ${event.body.reason}.`,
          { sessionId: session.sessionId },
        );
        this.#pending.push(
          untrusted(`session ${session.sessionId} interrupted`, event.body.reason),
        );
        break;
      case "session.error":
        this.#archiveResult(session, "error", event.body.message);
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

  #archiveResult(session: SessionRecord, kind: ResultKind, text: string): void {
    this.#archive?.recordResult({
      sessionId: session.sessionId,
      worker: session.worker,
      kind,
      text,
    });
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

  // An approval shows in every live conversation and in the one the owner last wrote from,
  // or everywhere when there is none; a conversation that is not live gets no other notice.
  #approvalRequested(worker: string, request: ApprovalRequest): void {
    if (this.#approvals.has(request.requestId)) {
      return;
    }
    const pending: PendingApproval = { request, worker, shownIn: new Set() };
    this.#approvals.set(request.requestId, pending);
    const last = this.#last();
    for (const conversation of this.#conversations.values()) {
      if (conversation.capabilities.live || !last || conversation === last) {
        this.#showApproval(conversation, pending);
      }
    }
    const text = `Approval needed: ${request.sessionId} on ${worker}, ${request.rule.description} (${request.requestId}).`;
    this.#record("notice", null, text);
    for (const conversation of last ? [last] : this.#conversations.values()) {
      if (conversation.capabilities.live) {
        conversation.send({ type: "notice", text });
      }
    }
  }

  #showApproval(conversation: Conversation, pending: PendingApproval): void {
    pending.shownIn.add(conversation.id);
    conversation.send({
      type: "approval",
      approval: { ...pending.request, workstation: pending.worker },
    });
  }

  // A worker's hello lists the requests it still holds. The hub adds the ones it lost in a
  // restart, and drops the ones the worker no longer has (it restarted too, or the resolution
  // was never delivered).
  syncApprovals(worker: string, requests: ApprovalRequest[]): void {
    const held = new Set(requests.map((request) => request.requestId));
    for (const [requestId, pending] of [...this.#approvals]) {
      if (pending.worker === worker && !held.has(requestId)) {
        this.#settle(requestId, pending, "interrupted");
      }
    }
    for (const request of requests) {
      if (!this.#approvals.has(request.requestId)) {
        this.#approvalRequested(worker, request);
      }
    }
  }

  #approvalResolved(worker: string, body: WorkerEvent<"approval.resolved">["body"]): void {
    const pending = this.#approvals.get(body.requestId);
    if (!pending || pending.worker !== worker) {
      return;
    }
    this.#settle(body.requestId, pending, body.outcome);
  }

  #settle(requestId: string, pending: PendingApproval, outcome: ApprovalOutcome): void {
    this.#approvals.delete(requestId);
    for (const id of pending.shownIn) {
      this.#conversations.get(id)?.send({ type: "approval.resolved", requestId, outcome });
    }
  }

  #last(): Conversation | undefined {
    return this.#lastActive ? this.#conversations.get(this.#lastActive) : undefined;
  }

  // What each waiting approval is for, never the command it would run.
  pendingApprovals(): Array<{
    requestId: string;
    sessionId: string;
    worker: string;
    rule: string;
  }> {
    return [...this.#approvals.values()].map(({ request, worker }) => ({
      requestId: request.requestId,
      sessionId: request.sessionId,
      worker,
      rule: request.rule.description,
    }));
  }

  #describeApprovals(): string {
    const lines = [...this.#approvals.values()].map(
      ({ request, worker }) =>
        `- ${request.requestId} for ${request.sessionId} on ${worker}: ${request.rule.description}`,
    );
    return ["Approvals waiting for the user:", ...(lines.length > 0 ? lines : ["- none"])].join(
      "\n",
    );
  }

  // A one-line notice from the hub's code, never from the LLM.
  announce(text: string): void {
    this.#notify(text);
  }

  // A notice to every conversation, for what the owner must see wherever they are looking.
  alert(text: string): void {
    this.#deliver({ text, to: "all" });
  }

  #record(kind: HistoryEntry["kind"], channel: string | null, text: string): number | undefined {
    return this.#history?.append({ at: this.#now(), kind, channel, text });
  }

  // The owner's verdict on the reply `id`, or none to withdraw it.
  rate(conversation: Conversation, id: number, feedback: Feedback | null): void {
    if (!this.#history?.rate(id, feedback, this.#now())) {
      conversation.send({ type: "error", text: "No such reply to rate." });
      return;
    }
    log.info("feedback", { id, rating: feedback?.rating ?? null });
  }

  feedbackSince(since: number): { up: number; down: number } {
    return this.#history?.feedbackSince(since) ?? { up: 0, down: 0 };
  }

  #notify(text: string, session?: { sessionId: string; result?: string }): void {
    this.#deliver({ text, to: "last", ...session });
  }

  // During quiet hours a notice waits in memory for their end; approvals never come through
  // here. A restart drops what waits.
  #deliver(notice: HeldNotice): void {
    if (this.budget.quiet()) {
      this.#held.push(notice);
      log.info("notice.held", { text: notice.text, held: this.#held.length });
      return;
    }
    this.#send(notice);
  }

  #send({ text, to, sessionId, result }: HeldNotice): void {
    this.#record("notice", null, text);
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

  // Delivers what quiet hours held once they have ended, and tells the live conversations
  // when they begin or end. Called on a timer and after a reload.
  releaseNotices(): void {
    if (this.budget.quiet()) {
      if (!this.#quietShown) {
        this.#toLive(this.#budgetOutput());
      }
      return;
    }
    if (this.#quietShown) {
      this.#toLive(this.#budgetOutput());
    }
    for (const notice of this.#held.splice(0)) {
      this.#send(notice);
    }
  }

  async #compose(text: string): Promise<string> {
    const budget = this.budget.describe();
    const notes = await this.#memory.excerpt([...this.router.projects], text);
    const proposals = this.#memory.proposals();
    const state = [
      this.registry.describe(),
      this.router.describe(),
      this.waiting.describe(),
      ...(budget === null ? [] : [budget]),
      this.#describeApprovals(),
      notes.summary,
      `Rule proposals waiting for the user: ${proposals.length > 0 ? proposals.map((p) => p.id).join(", ") : "none"}`,
      `Changes proposed to the user: ${
        this.proposals
          .list()
          .map((p) => `${p.id} (${p.summary})`)
          .join(", ") || "none"
      }`,
    ];
    const parts = [`<state>\n${state.join("\n")}\n</state>`, ...notes.notes];
    if (this.#handOver !== null) {
      parts.push(this.#handOver);
      this.#handOver = null;
    }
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
        if (this.#rotateFor !== null) {
          await this.#rotate(this.#rotateFor);
        }
        const next = this.#queue.shift();
        if (!next) {
          break;
        }
        if (next.apply) {
          await this.#apply(next.conversation, next.apply);
          continue;
        }
        const turn = next.voice ? await this.#hear(next, next.voice) : next;
        if (!turn) {
          continue;
        }
        const text = turn.text.trim();
        const rule = RULE_COMMAND.exec(text);
        if (text === RELOAD_COMMAND) {
          await this.#reload(turn.conversation);
        } else if (text === NEW_COMMAND) {
          await this.#rotate({ kind: "request" }, turn.conversation);
        } else if (rule) {
          await this.#answerRule(turn.conversation, rule[1]?.toLowerCase(), rule[2]?.toLowerCase());
        } else {
          await this.#turn(turn);
          this.#checkContext();
        }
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
      this.#record("user", turn.conversation.channel, turn.text);
      return { conversation: turn.conversation, text: turn.text };
    }
    const text = `${typed === "" ? "" : `${typed}\n\n`}${TRANSCRIBED} ${heard.text}`;
    this.#record("user", turn.conversation.channel, text);
    turn.conversation.send({ type: "notice", text: `Heard: ${heard.text}` });
    return { ...turn, text };
  }

  #checkContext(): void {
    const percent = this.#agent.contextPercent();
    if (percent !== null && percent >= this.#rotation.contextPercent) {
      this.#rotateFor = { kind: "context", percent };
    }
  }

  #buildHandOver(reason: RotationReason, summary: string | null): string {
    return handOver(reason, summary, this.#history?.recent(EXCHANGES_LIMIT) ?? []);
  }

  // Runs in the queue, so a session is never replaced during a turn. The owner is told in the
  // conversation that asked, or like any notice.
  async #rotate(reason: RotationReason, conversation?: Conversation): Promise<void> {
    this.#rotateFor = null;
    // Renewing a session that has not answered yet would drop the hand-over it still holds.
    if (this.#agent.turns() === 0) {
      conversation?.send({ type: "notice", text: "The hub session is already a new one." });
      return;
    }
    let summary: string | null;
    try {
      summary = await this.#agent.renew();
    } catch (error) {
      log.error("agent.renew.failed", { reason: reason.kind, error });
      const text = "The hub could not start a new session; the current one stays.";
      if (conversation) {
        conversation.send({ type: "error", text });
      } else {
        this.#notify(text);
      }
      return;
    }
    this.#handOver = this.#buildHandOver(reason, summary);
    log.info("agent.rotated", { reason: reason.kind, summary: summary !== null });
    const carried = summary === null ? "the last exchanges" : "a summary and the last exchanges";
    const text = `New hub session, ${describeReason(reason)}: it starts from the state, the notes, ${carried}.`;
    if (conversation) {
      this.#record("notice", null, text);
      conversation.send({ type: "notice", text });
    } else {
      this.#notify(text);
    }
  }

  // Reloading runs in the queue, between turns, so no turn sees half of the old settings.
  async #reload(conversation: Conversation, approved: Proposal["policies"] = []): Promise<boolean> {
    if (this.#configFile === undefined) {
      conversation.send({ type: "error", text: "This hub has no configuration file to reload." });
      return false;
    }
    await this.#memory.recordOwnerChanges().catch((error: unknown) => {
      log.error("memory.owner_changes.failed", { error });
    });
    const result = loadSettings(this.#configFile, this.#memory.dir);
    if (!result.ok) {
      log.error("config.reload.failed", { error: result.error });
      conversation.send({
        type: "error",
        text: `Reload failed; the previous configuration stays.\n${result.error}`,
      });
      return false;
    }
    const { projects, limits, retentionDays, rotation, waitHours, backup, rules, rulesFile } =
      result.settings;
    this.#rotation = rotation;
    this.waiting.configure(waitHours);
    this.router.setProjects(projects);
    this.budget.configure(limits);
    this.#archive?.configure(retentionDays);
    this.#archive?.purge();
    this.backup?.configure(backup);
    void this.backup?.runIfDue();
    this.#agent.setRules(rules);
    const policyVersion = await this.#memory.version(POLICY_FILE);
    this.policies.configure(result.settings.policy, projects, policyVersion, approved);
    log.info("config.reloaded", { projects: projects.length, rulesFile, policyVersion });
    this.#toLive(this.#budgetOutput());
    this.releaseNotices();
    this.checkWaiting();
    const count = `${projects.length} project${projects.length === 1 ? "" : "s"}`;
    conversation.send({
      type: "notice",
      text: `Reloaded: ${count}, ${rulesFile === null ? "the built-in rules" : "RULES.md"}, ${policyText(result.settings.policyFile, policyVersion)}.`,
    });
    return true;
  }

  async #answerRule(
    conversation: Conversation,
    answer: string | undefined,
    id: string | undefined,
  ): Promise<void> {
    if (answer === undefined || id === undefined) {
      const waiting = this.#memory.proposals();
      if (waiting.length === 0) {
        conversation.send({ type: "notice", text: "No rule proposal is waiting." });
      }
      for (const proposal of waiting) {
        conversation.send({ type: "notice", text: proposalNotice(proposal.id, proposal.text) });
      }
      return;
    }
    if (answer === "reject") {
      if (!this.#memory.reject(id)) {
        conversation.send({ type: "error", text: `No rule proposal ${id} is waiting.` });
        return;
      }
      this.#pending.push(`The user rejected rule proposal ${id}.`);
      conversation.send({ type: "notice", text: `Rejected rule ${id}; the rules are unchanged.` });
      return;
    }
    const result = await this.#memory.accept(id);
    if (!result.ok) {
      conversation.send({ type: "error", text: result.error });
      return;
    }
    const commit = result.value === null ? "" : ` (commit ${result.value})`;
    const rules = loadRules(this.#memory.dir);
    if (!rules.ok) {
      log.error("rules.load.failed", { error: rules.error });
      conversation.send({
        type: "error",
        text: `Added rule ${id} to ${ACCEPTED_RULES_FILE}${commit}, but the rules could not be read; the previous ones stay until /reload.\n${rules.error}`,
      });
      return;
    }
    this.#agent.setRules(rules.value.rules);
    this.#pending.push(`The user accepted rule proposal ${id}: it is now part of your rules.`);
    conversation.send({
      type: "notice",
      text: `Added rule ${id} to ${ACCEPTED_RULES_FILE}${commit}.`,
    });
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
    const designation = parseDesignation(turn.text);
    if (designation !== null && !this.registry.knows(designation.workstation)) {
      turn.conversation.send({
        type: "error",
        text: `Unknown workstation @${designation.workstation}.`,
      });
      return;
    }
    if (designation !== null && designation.text === "") {
      turn.conversation.send({
        type: "error",
        text: `Add a message after @${designation.workstation}.`,
      });
      return;
    }
    const started = performance.now();
    this.router.designate(designation?.workstation ?? null);
    this.router.origin = turn.conversation.id;
    this.#turnConversation = turn.conversation;
    try {
      const reply = await this.#agent.ask(await this.#compose(designation?.text ?? turn.text));
      const id = this.#record("reply", turn.conversation.channel, reply);
      const spoken = turn.voice ? await this.#speak(reply) : null;
      turn.conversation.send({
        type: "reply",
        text: reply,
        ...(id === undefined ? {} : { id }),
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
        designated: designation?.workstation,
        ms: Math.round(performance.now() - started),
      });
    } catch (error) {
      log.error("turn.failed", { conversation: turn.conversation.id, error });
      turn.conversation.send({ type: "error", text: "The hub could not answer this message." });
    } finally {
      this.#turnConversation = null;
      this.router.origin = null;
      this.router.designate(null);
    }
  }
}
