import type {
  ApprovalAnswer,
  ApprovalOutcome,
  ApprovalRequest,
  HistoryEntry,
  WorkerEvent,
} from "@pi-lot/protocol";
import type { QueueLevel } from "@pi-lot/protocol/link";
import { ActivityLog } from "./activity.ts";
import type { Agent } from "./agent.ts";
import type { Budget } from "./budget.ts";
import type { ChannelHub, Conversation, Inbound, Output } from "./channel.ts";
import { log } from "./log.ts";
import type { Registry, SessionRecord } from "./registry.ts";
import { parseDesignation, type Router } from "./routing.ts";
import { loadSettings } from "./settings.ts";

interface Turn {
  conversation: Conversation;
  text: string;
}

export const RELOAD_COMMAND = "/reload";

// A notice kept for the end of quiet hours, and who it goes to when they end.
interface HeldNotice {
  text: string;
  to: "last" | "live" | "all";
}

// What a newly connected live conversation is shown of the earlier exchange.
export const HISTORY_ON_CONNECT = 200;

// The conversation the hub keeps: the owner's messages, the hub's replies and its notices, each
// with the channel it came from (null for a notice the hub raised itself).
export interface ConversationHistory {
  append(entry: HistoryEntry): void;
  recent(limit: number): HistoryEntry[];
  between(from: number, to: number): HistoryEntry[];
}

interface PendingApproval {
  request: ApprovalRequest;
  worker: string;
  shownIn: Set<string>;
}

export function untrusted(source: string, text: string): string {
  const escapeMarkup = (value: string) => value.replaceAll("<", "&lt;").replaceAll('"', "&quot;");
  return `<untrusted source="${escapeMarkup(source)}">\n${escapeMarkup(text)}\n</untrusted>`;
}

function unavailableText(channel: string): string {
  return `${channel} is unavailable: replies and approvals do not reach it until it reconnects.`;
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
  readonly router: Router;
  readonly budget: Budget;
  #agent: Agent;
  #configFile: string | undefined;
  #conversations = new Map<string, Conversation>();
  #lastActive: string | null = null;
  #queue: Turn[] = [];
  #busy = false;
  #pending: string[] = [];
  #approvals = new Map<string, PendingApproval>();
  #idle: Promise<void> = Promise.resolve();
  #markIdle: () => void = () => {};
  #sessionsDirty = false;
  #unavailable = new Set<string>();
  #held: HeldNotice[] = [];
  #quietShown = false;
  #history: ConversationHistory | undefined;
  #activity = new ActivityLog();
  // The session each live conversation shows, by conversation id.
  #following = new Map<string, string>();

  constructor(options: {
    router: Router;
    agent: Agent;
    configFile?: string;
    history?: ConversationHistory;
  }) {
    this.#history = options.history;
    this.router = options.router;
    this.registry = options.router.registry;
    this.budget = options.router.budget;
    this.#agent = options.agent;
    this.#configFile = options.configFile;
    this.registry.onSpend((delta) => this.budget.record(delta));
    // A worker's hello saves every session it reports: one list per tick, not one per session.
    this.registry.onChange(() => {
      if (this.#sessionsDirty) {
        return;
      }
      this.#sessionsDirty = true;
      queueMicrotask(() => {
        this.#sessionsDirty = false;
        this.#toLive(this.sessionsOutput());
        this.#toLive(this.#budgetOutput());
      });
    });
  }

  sessionsOutput(): Output {
    return {
      type: "sessions",
      sessions: [...this.registry.sessions.values()].map((s) => ({
        sessionId: s.sessionId,
        workstation: s.worker,
        cwd: s.cwd,
        label: s.label ?? null,
        status: s.status,
        cost: s.cost,
        result: s.result ?? null,
      })),
    };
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
    if (message.attachments.length > 0) {
      conversation.send({ type: "notice", text: "Attachments are not read: the hub takes text." });
    }
    if (message.text.trim() === "") {
      return;
    }
    this.#record("user", message.channel, message.text);
    this.#queue.push({ conversation, text: message.text });
    if (this.#busy) {
      conversation.send({ type: "queued", position: this.#queue.length });
      return;
    }
    void this.#drain();
  }

  idle(): Promise<void> {
    return this.#idle;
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

  workerEvent(worker: string, event: WorkerEvent): void {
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
        this.#notify(`Session ${sessionName(session)} on ${worker} finished.`);
        this.#pending.push(untrusted(`session ${session.sessionId} result`, event.body.excerpt));
        break;
      case "session.interrupted":
        this.#notify(
          `Session ${sessionName(session)} on ${worker} was interrupted: ${event.body.reason}.`,
        );
        this.#pending.push(
          untrusted(`session ${session.sessionId} interrupted`, event.body.reason),
        );
        break;
      case "session.error":
        this.#notify(`Session ${sessionName(session)} on ${worker} failed: ${event.body.message}`);
        this.#pending.push(untrusted(`session ${session.sessionId} error`, event.body.message));
        break;
      default:
        break;
    }
  }

  // Activity is session output: it goes to the conversations following the session, never
  // into a turn's prompt.
  #relayActivity(worker: string, body: WorkerEvent<"session.activity">["body"]): void {
    if (this.registry.sessions.get(body.sessionId)?.worker !== worker) {
      log.debug("worker.activity.unmatched", { worker, sessionId: body.sessionId });
      return;
    }
    const activity = this.#activity.apply(body);
    for (const [id, sessionId] of this.#following) {
      if (sessionId === body.sessionId) {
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

  #record(kind: HistoryEntry["kind"], channel: string | null, text: string): void {
    this.#history?.append({ at: Date.now(), kind, channel, text });
  }

  #notify(text: string): void {
    this.#deliver({ text, to: "last" });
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

  #send({ text, to }: HeldNotice): void {
    this.#record("notice", null, text);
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

  #compose(text: string): string {
    const budget = this.budget.describe();
    const state = [
      this.registry.describe(),
      this.router.describe(),
      ...(budget === null ? [] : [budget]),
      this.#describeApprovals(),
    ];
    const parts = [`<state>\n${state.join("\n")}\n</state>`];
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
      let turn = this.#queue.shift();
      while (turn) {
        if (turn.text.trim() === RELOAD_COMMAND) {
          this.#reload(turn.conversation);
        } else {
          await this.#turn(turn);
        }
        turn = this.#queue.shift();
      }
    } finally {
      this.#busy = false;
      this.#markIdle();
    }
  }

  // Reloading runs in the queue, between turns, so no turn sees half of the old settings.
  #reload(conversation: Conversation): void {
    if (this.#configFile === undefined) {
      conversation.send({ type: "error", text: "This hub has no configuration file to reload." });
      return;
    }
    const result = loadSettings(this.#configFile);
    if (!result.ok) {
      log.error("config.reload.failed", { error: result.error });
      conversation.send({
        type: "error",
        text: `Reload failed; the previous configuration stays.\n${result.error}`,
      });
      return;
    }
    const { projects, limits, rules, rulesFile } = result.settings;
    this.router.setProjects(projects);
    this.budget.configure(limits);
    this.#agent.setRules(rules);
    log.info("config.reloaded", { projects: projects.length, rulesFile });
    this.#toLive(this.#budgetOutput());
    this.releaseNotices();
    const count = `${projects.length} project${projects.length === 1 ? "" : "s"}`;
    conversation.send({
      type: "notice",
      text: `Reloaded: ${count}, ${rulesFile === null ? "the built-in rules" : "RULES.md"}.`,
    });
  }

  async #turn(turn: Turn): Promise<void> {
    const designation = parseDesignation(turn.text);
    if (designation !== null && !this.registry.workers.has(designation.workstation)) {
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
    try {
      const reply = await this.#agent.ask(this.#compose(designation?.text ?? turn.text));
      this.#record("reply", turn.conversation.channel, reply);
      turn.conversation.send({ type: "reply", text: reply });
      log.info("turn.done", {
        conversation: turn.conversation.id,
        designated: designation?.workstation,
        ms: Math.round(performance.now() - started),
      });
    } catch (error) {
      log.error("turn.failed", { conversation: turn.conversation.id, error });
      turn.conversation.send({ type: "error", text: "The hub could not answer this message." });
    } finally {
      this.router.designate(null);
    }
  }
}
