// Runs the agent for each conversation, independently of the chat platform:
// one queue per conversation, the lifecycle of each run, the questions the
// agent asks, and the events the chat layer turns into messages.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { ChannelRef, NewChannel } from "./channels.ts";
import type { Logger } from "./log.ts";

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

export type AgentProgress =
  | { type: "tool_start"; id: string; tool: string; args: unknown }
  | { type: "tool_end"; id: string; isError: boolean };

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

// What the chat layer knows of a conversation; the runner adds the questions.
export type ConversationContext = Omit<RoomContext, "askUser">;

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

export type RunnerEvent =
  | {
      type: "run_started";
      conversationId: string;
      runId: string;
      sender: string;
    }
  | {
      type: "run_progress";
      conversationId: string;
      runId: string;
      progress: AgentProgress;
    }
  | {
      type: "question_asked";
      conversationId: string;
      runId: string;
      questionId: string;
      question: string;
      options?: string[];
    }
  | {
      type: "question_resolved";
      conversationId: string;
      runId: string;
      questionId: string;
      answer: string;
      source: string;
    }
  | {
      type: "question_abandoned";
      conversationId: string;
      runId: string;
      questionId: string;
      reason: "abandoned" | "shutdown";
    }
  | {
      type: "run_finished";
      conversationId: string;
      runId: string;
      reply: string;
    }
  | { type: "run_failed"; conversationId: string; runId: string; error: string }
  | { type: "run_interrupted"; conversationId: string; runId: string };

export type RunnerListener = (event: RunnerEvent) => void | Promise<void>;

export interface WaitingQuestion {
  questionId: string;
  asker: string;
  question: string;
  options?: string[];
}

export interface LastReply {
  text: string;
  at: Date;
}

// Where a conversation stands: `queued` counts the tasks waiting behind the
// one in progress, if any.
export interface Activity {
  running: boolean;
  queued: number;
  question?: WaitingQuestion;
  lastReply?: LastReply;
}

export type AnswerResult = "accepted" | "resolved" | "unknown";

export const QUESTION_ABANDONED = "the question was abandoned";

export const QUESTION_ALREADY_WAITING =
  "another question is already waiting for an answer";

interface Answer {
  text: string;
  source: string;
}

interface Question extends WaitingQuestion {
  conversationId: string;
  resolve: (answer: Answer) => void;
  reject: (error: Error) => void;
}

// Enough to tell a late answer from one to a question that never existed.
const RESOLVED_LIMIT = 100;

export interface RunnerOptions {
  agent: Agent;
  log: Logger;
}

export class Runner {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly queued = new Map<string, number>();
  private readonly running = new Set<string>();
  private readonly lastReplies = new Map<string, LastReply>();
  private readonly listeners: RunnerListener[] = [];
  private readonly questions = new Map<string, Question>();
  private readonly waiting = new Map<string, string>();
  private readonly resolved: string[] = [];
  private readonly shutdown = new AbortController();
  private stopping = false;

  private readonly agent: Agent;
  private readonly log: Logger;

  constructor({ agent, log }: RunnerOptions) {
    this.agent = agent;
    this.log = log;
  }

  subscribe(listener: RunnerListener): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) {
        this.listeners.splice(index, 1);
      }
    };
  }

  // Tasks of a conversation run one at a time, in order; conversations run
  // concurrently. Once the runner stops, queued tasks are skipped.
  enqueue(conversationId: string, task: () => Promise<void>): void {
    const previous = this.queues.get(conversationId) ?? Promise.resolve();
    this.count(conversationId, 1);
    const next = previous
      .then(() => {
        this.count(conversationId, -1);
        return this.stopping ? undefined : task();
      })
      .catch((error: unknown) => {
        this.log.error(
          { roomId: conversationId, err: error },
          "room task failed",
        );
      });
    this.queues.set(conversationId, next);
    void next.finally(() => {
      if (this.queues.get(conversationId) === next) {
        this.queues.delete(conversationId);
      }
    });
  }

  activity(conversationId: string): Activity {
    return {
      running: this.running.has(conversationId),
      queued: this.queued.get(conversationId) ?? 0,
      question: this.waitingQuestion(conversationId),
      lastReply: this.lastReplies.get(conversationId),
    };
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.queues.values()]);
  }

  // Runs still going after the grace period are aborted, and end as
  // interrupted. Tasks queued behind them are skipped.
  async stop(graceMs: number): Promise<void> {
    this.stopping = true;
    const finished = await Promise.race([
      this.drain().then(() => true),
      sleep(graceMs).then(() => false),
    ]);
    if (!finished) {
      this.log.info("aborting the runs still going");
      this.shutdown.abort();
      await this.drain();
    }
  }

  // Called from a task of the conversation's queue, which it holds until the
  // listeners of the run's last event are done: the next run cannot start
  // before this one's answer is out.
  async run(
    conversationId: string,
    prompt: Prompt,
    context: () => Promise<ConversationContext>,
  ): Promise<void> {
    const runId = randomUUID();
    const base = { conversationId, runId };
    this.running.add(conversationId);
    try {
      await this.execute(base, prompt, context);
    } finally {
      this.running.delete(conversationId);
    }
  }

  private async execute(
    base: { conversationId: string; runId: string },
    prompt: Prompt,
    context: () => Promise<ConversationContext>,
  ): Promise<void> {
    const { conversationId } = base;
    await this.emit({ type: "run_started", ...base, sender: prompt.sender });
    let outcome: RunnerEvent;
    try {
      const startedAt = Date.now();
      const room: RoomContext = {
        ...(await context()),
        askUser: (question, options, signal) =>
          this.ask(base, prompt.sender, question, options, signal),
      };
      const reply = await this.agent.reply(conversationId, prompt, {
        room,
        onProgress: (progress) =>
          this.notify({ type: "run_progress", ...base, progress }),
        signal: this.shutdown.signal,
      });
      this.log.info(
        {
          roomId: conversationId,
          durationMs: Date.now() - startedAt,
          chars: reply.length,
        },
        "agent replied",
      );
      this.lastReplies.set(conversationId, { text: reply, at: new Date() });
      outcome = { type: "run_finished", ...base, reply };
    } catch (error) {
      if (this.shutdown.signal.aborted) {
        this.log.info(
          { roomId: conversationId },
          "run interrupted by the shutdown",
        );
        outcome = { type: "run_interrupted", ...base };
      } else {
        this.log.error(
          { roomId: conversationId, err: error },
          "agent failed to reply",
        );
        const reason = error instanceof Error ? error.message : String(error);
        outcome = { type: "run_failed", ...base, error: reason };
      }
    }
    await this.emit(outcome);
  }

  waitingQuestion(conversationId: string): WaitingQuestion | undefined {
    const id = this.waiting.get(conversationId);
    const question = id ? this.questions.get(id) : undefined;
    return (
      question && {
        questionId: question.questionId,
        asker: question.asker,
        question: question.question,
        options: question.options,
      }
    );
  }

  // The first answer wins; any later one is ignored.
  answer(questionId: string, text: string, source: string): AnswerResult {
    const question = this.questions.get(questionId);
    if (!question) {
      const result = this.resolved.includes(questionId)
        ? "resolved"
        : "unknown";
      this.log.info({ questionId, source, result }, "ignoring an answer");
      return result;
    }
    this.log.debug(
      { roomId: question.conversationId, questionId, source },
      "question answered",
    );
    this.settle(question);
    question.resolve({ text, source });
    return "accepted";
  }

  // The waiting question, if any, fails with `message`, which the agent reads.
  abandon(conversationId: string, message: string): void {
    const id = this.waiting.get(conversationId);
    const question = id ? this.questions.get(id) : undefined;
    if (question) {
      this.log.info({ roomId: conversationId }, "abandoning the question");
      this.settle(question);
      question.reject(new Error(message));
    }
  }

  // The question is registered before it is announced, so an answer that
  // arrives while it is being posted is not lost. A listener that cannot
  // announce it fails the question, since no one would see it.
  private async ask(
    run: { conversationId: string; runId: string },
    asker: string,
    question: string,
    options?: string[],
    signal?: AbortSignal,
  ): Promise<string> {
    const { conversationId } = run;
    if (this.waiting.has(conversationId)) {
      throw new Error(QUESTION_ALREADY_WAITING);
    }
    if (signal?.aborted) {
      throw new Error(QUESTION_ABANDONED);
    }
    const {
      promise: answered,
      resolve,
      reject,
    } = Promise.withResolvers<Answer>();
    // Abandoned while the question is still being posted, nothing awaits it yet.
    answered.catch(() => undefined);
    const entry: Question = {
      questionId: randomUUID(),
      conversationId,
      asker,
      question,
      options,
      resolve,
      reject,
    };
    this.questions.set(entry.questionId, entry);
    this.waiting.set(conversationId, entry.questionId);
    const abort = () => {
      if (this.questions.get(entry.questionId) === entry) {
        this.settle(entry);
        entry.reject(new Error(QUESTION_ABANDONED));
      }
    };
    signal?.addEventListener("abort", abort, { once: true });
    const ids = { ...run, questionId: entry.questionId };
    try {
      const failures = await this.emit({
        type: "question_asked",
        ...ids,
        question,
        options,
      });
      if (failures.length > 0) {
        if (this.questions.get(entry.questionId) === entry) {
          this.settle(entry);
        }
        throw failures[0];
      }
      let answer: Answer;
      try {
        answer = await answered;
      } catch (error) {
        await this.emit({
          type: "question_abandoned",
          ...ids,
          reason: this.shutdown.signal.aborted ? "shutdown" : "abandoned",
        });
        throw error;
      }
      await this.emit({
        type: "question_resolved",
        ...ids,
        answer: answer.text,
        source: answer.source,
      });
      return answer.text;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  private count(conversationId: string, delta: number): void {
    const count = (this.queued.get(conversationId) ?? 0) + delta;
    if (count > 0) {
      this.queued.set(conversationId, count);
    } else {
      this.queued.delete(conversationId);
    }
  }

  private settle(question: Question): void {
    this.questions.delete(question.questionId);
    if (this.waiting.get(question.conversationId) === question.questionId) {
      this.waiting.delete(question.conversationId);
    }
    this.resolved.push(question.questionId);
    this.resolved.splice(0, this.resolved.length - RESOLVED_LIMIT);
  }

  // Listeners are awaited one after the other; a failing one is logged and
  // does not stop the others. Returns the failures.
  private async emit(event: RunnerEvent): Promise<unknown[]> {
    const failures: unknown[] = [];
    for (const listener of [...this.listeners]) {
      try {
        await listener(event);
      } catch (error) {
        failures.push(error);
        this.listenerFailed(event, error);
      }
    }
    return failures;
  }

  // Progress comes from a synchronous callback and is not awaited, so that
  // every listener sees each step in order.
  private notify(event: RunnerEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        void Promise.resolve(listener(event)).catch((error: unknown) =>
          this.listenerFailed(event, error),
        );
      } catch (error) {
        this.listenerFailed(event, error);
      }
    }
  }

  private listenerFailed(event: RunnerEvent, error: unknown): void {
    this.log.warn(
      { roomId: event.conversationId, event: event.type, err: error },
      "event listener failed",
    );
  }
}
