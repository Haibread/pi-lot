import { pino } from "pino";
import { describe, expect, it, vi } from "vitest";
import {
  type Agent,
  type ConversationContext,
  type Prompt,
  QUESTION_ABANDONED,
  QUESTION_ALREADY_WAITING,
  Runner,
  type RunnerEvent,
} from "../src/runner.ts";
import { fakeAgent } from "./fakes.ts";

const ALICE = "@alice:localhost";
const A = "!a:localhost";
const B = "!b:localhost";

const context = async (): Promise<ConversationContext> => ({ lobby: false });

function prompt(text: string): Prompt {
  return { text, images: [], sender: ALICE };
}

function setup(reply?: Agent["reply"]) {
  const agent = fakeAgent(reply);
  const runner = new Runner({ agent, log: pino({ level: "silent" }) });
  const events: RunnerEvent[] = [];
  runner.subscribe((event) => {
    events.push(event);
  });
  const run = (conversationId: string, text: string) =>
    runner.enqueue(conversationId, () =>
      runner.run(conversationId, prompt(text), context),
    );
  return { agent, runner, events, run };
}

function types(events: RunnerEvent[]): string[] {
  return events.map((event) => event.type);
}

// Asks one question when prompted with "ask", and returns its answer.
async function asking(
  _conversation: string,
  { text }: Prompt,
  { room }: Parameters<Agent["reply"]>[2],
): Promise<string> {
  if (text !== "ask") {
    return `echo: ${text}`;
  }
  return `answer: ${await room.askUser("Which one?", ["a", "b"])}`;
}

describe("Runner queues", () => {
  it("runs a conversation's prompts one at a time, in order, and conversations in parallel", async () => {
    const order: string[] = [];
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    const { runner, run } = setup(async (conversation, { text }) => {
      order.push(`start ${conversation} ${text}`);
      if (conversation === A && text === "1") {
        await gate;
      }
      order.push(`end ${conversation} ${text}`);
      return text;
    });
    run(A, "1");
    run(A, "2");
    run(B, "1");
    await vi.waitFor(() => expect(order).toContain(`end ${B} 1`));
    expect(order).not.toContain(`start ${A} 2`);

    open();
    await runner.drain();
    expect(order.filter((step) => step.includes(A))).toEqual([
      `start ${A} 1`,
      `end ${A} 1`,
      `start ${A} 2`,
      `end ${A} 2`,
    ]);
  });

  it("starts the next run only once the last one's listeners are done", async () => {
    const { runner, events, run } = setup();
    const order: string[] = [];
    runner.subscribe(async (event) => {
      if (event.type === "run_finished") {
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(`posted ${event.reply}`);
      } else if (event.type === "run_started") {
        order.push("started");
      }
    });
    run(A, "1");
    run(A, "2");
    await runner.drain();
    expect(order).toEqual([
      "started",
      "posted echo: 1",
      "started",
      "posted echo: 2",
    ]);
    expect(types(events)).toEqual([
      "run_started",
      "run_finished",
      "run_started",
      "run_finished",
    ]);
  });

  it("tells whether a conversation runs, what waits, and its last reply", async () => {
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    const { agent, runner, run } = setup(async (_room, { text }) => {
      if (text === "1") {
        await gate;
      }
      return `echo: ${text}`;
    });
    expect(runner.activity(A)).toEqual({ running: false, queued: 0 });
    run(A, "1");
    run(A, "2");
    await vi.waitFor(() => expect(agent.reply).toHaveBeenCalled());
    expect(runner.activity(A)).toMatchObject({ running: true, queued: 1 });

    open();
    await runner.drain();
    expect(runner.activity(A)).toEqual({
      running: false,
      queued: 0,
      lastReply: { text: "echo: 2", at: expect.any(Date) },
    });
  });

  it("keeps running when a task or a listener fails", async () => {
    const { runner, events, run } = setup();
    runner.subscribe(() => {
      throw new Error("cannot post");
    });
    runner.enqueue(A, async () => {
      throw new Error("broken task");
    });
    run(A, "1");
    await runner.drain();
    expect(events.at(-1)).toMatchObject({
      type: "run_finished",
      reply: "echo: 1",
    });
  });
});

describe("Runner runs", () => {
  it("emits a run's events in order, with the same ids", async () => {
    const { runner, events, run } = setup(async (_room, _prompt, options) => {
      options.onProgress?.({
        type: "tool_start",
        id: "1",
        tool: "bash",
        args: { command: "ls" },
      });
      options.onProgress?.({ type: "tool_end", id: "1", isError: false });
      return "done";
    });
    run(A, "go");
    await runner.drain();
    expect(types(events)).toEqual([
      "run_started",
      "run_progress",
      "run_progress",
      "run_finished",
    ]);
    const runIds = new Set(
      events.map((event) => "runId" in event && event.runId),
    );
    expect(runIds.size).toBe(1);
    expect(events[0]).toMatchObject({ conversationId: A, sender: ALICE });
    expect(events[3]).toMatchObject({ reply: "done" });
  });

  it("reports a failed run with its reason", async () => {
    const { runner, events, run } = setup(async () => {
      throw new Error("quota exceeded");
    });
    run(A, "go");
    await runner.drain();
    expect(events.at(-1)).toMatchObject({
      type: "run_failed",
      conversationId: A,
      error: "quota exceeded",
    });
  });

  it("interrupts the runs still going after the grace period, and skips the queued ones", async () => {
    const { agent, runner, events, run } = setup(
      (_room, _prompt, { signal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () =>
            reject(new Error("the run was aborted")),
          );
        }),
    );
    run(A, "slow");
    run(A, "queued");
    await vi.waitFor(() => expect(agent.reply).toHaveBeenCalled());
    await runner.stop(10);
    expect(types(events)).toEqual(["run_started", "run_interrupted"]);
    expect(agent.reply).toHaveBeenCalledTimes(1);
  });

  it("lets a run end within the grace period", async () => {
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    const { agent, runner, events, run } = setup(async () => {
      await gate;
      return "done";
    });
    run(A, "quick");
    await vi.waitFor(() => expect(agent.reply).toHaveBeenCalled());
    const stopped = runner.stop(1_000);
    open();
    await stopped;
    expect(types(events)).toEqual(["run_started", "run_finished"]);
  });
});

describe("Runner questions", () => {
  it("announces a question, takes the first answer and ignores later ones", async () => {
    const { runner, events, run } = setup(asking);
    run(A, "ask");
    await vi.waitFor(() => expect(types(events)).toContain("question_asked"));
    const waiting = runner.waitingQuestion(A);
    expect(waiting).toEqual({
      questionId: expect.any(String),
      asker: ALICE,
      question: "Which one?",
      options: ["a", "b"],
    });
    const id = waiting?.questionId ?? "";

    expect(runner.answer(id, "b", "api")).toBe("accepted");
    expect(runner.answer(id, "a", "matrix")).toBe("resolved");
    await runner.drain();
    expect(runner.answer("no-such-question", "a", "api")).toBe("unknown");
    expect(runner.waitingQuestion(A)).toBeUndefined();
    expect(types(events)).toEqual([
      "run_started",
      "question_asked",
      "question_resolved",
      "run_finished",
    ]);
    expect(events[1]).toMatchObject({
      conversationId: A,
      questionId: id,
      question: "Which one?",
      options: ["a", "b"],
    });
    expect(events[2]).toMatchObject({
      questionId: id,
      answer: "b",
      source: "api",
    });
    expect(events[3]).toMatchObject({ reply: "answer: b" });
  });

  it("keeps an answer given while the question is being announced", async () => {
    const { runner, events, run } = setup(asking);
    runner.subscribe((event) => {
      if (event.type === "question_asked") {
        runner.answer(event.questionId, "a", "matrix");
      }
    });
    run(A, "ask");
    await runner.drain();
    expect(events.at(-1)).toMatchObject({ reply: "answer: a" });
  });

  it("refuses a second question while one is waiting", async () => {
    let second: unknown;
    const { runner, run } = setup(async (_room, _prompt, { room }) => {
      const first = room.askUser("First?");
      second = await room.askUser("Second?").catch((error: Error) => error);
      return `answer: ${await first}`;
    });
    run(A, "go");
    await vi.waitFor(() => expect(second).toBeDefined());
    expect((second as Error).message).toBe(QUESTION_ALREADY_WAITING);
    const id = runner.waitingQuestion(A)?.questionId ?? "";
    runner.answer(id, "yes", "matrix");
    await runner.drain();
  });

  it("fails an abandoned question with the reason, and announces it", async () => {
    let outcome: unknown;
    const { runner, events, run } = setup(async (_room, _prompt, { room }) => {
      outcome = await room
        .askUser("Sure?")
        .catch((error: Error) => error.message);
      return "stopped";
    });
    run(A, "go");
    await vi.waitFor(() => expect(runner.waitingQuestion(A)).toBeDefined());
    const id = runner.waitingQuestion(A)?.questionId ?? "";
    runner.abandon(A, "start over");
    await runner.drain();
    expect(outcome).toBe("start over");
    expect(runner.answer(id, "yes", "api")).toBe("resolved");
    expect(events.find((e) => e.type === "question_abandoned")).toMatchObject({
      questionId: id,
      reason: "abandoned",
    });
  });

  it("abandons the question when the tool's signal aborts", async () => {
    const controller = new AbortController();
    let outcome: unknown;
    const { runner, run } = setup(async (_room, _prompt, { room }) => {
      const asked = room.askUser("Sure?", undefined, controller.signal);
      controller.abort();
      outcome = await asked.catch((error: Error) => error.message);
      return "stopped";
    });
    run(A, "go");
    await runner.drain();
    expect(outcome).toBe(QUESTION_ABANDONED);
  });

  it("says a question abandoned by the shutdown was", async () => {
    const { runner, events, run } = setup(
      async (_room, _prompt, { room, signal }) => {
        const controller = new AbortController();
        signal?.addEventListener("abort", () => controller.abort());
        await room.askUser("Sure?", undefined, controller.signal);
        throw new Error("the run was aborted");
      },
    );
    run(A, "go");
    await vi.waitFor(() => expect(runner.waitingQuestion(A)).toBeDefined());
    await runner.stop(10);
    expect(types(events)).toEqual([
      "run_started",
      "question_asked",
      "question_abandoned",
      "run_interrupted",
    ]);
    expect(events[2]).toMatchObject({ reason: "shutdown" });
  });

  it("fails the question when it cannot be announced", async () => {
    let outcome: unknown;
    const { runner, run } = setup(async (_room, _prompt, { room }) => {
      outcome = await room.askUser("Sure?").catch((error: Error) => error);
      return "stopped";
    });
    runner.subscribe((event) => {
      if (event.type === "question_asked") {
        throw new Error("cannot post");
      }
    });
    run(A, "go");
    await runner.drain();
    expect((outcome as Error).message).toBe("cannot post");
    expect(runner.waitingQuestion(A)).toBeUndefined();
  });
});
