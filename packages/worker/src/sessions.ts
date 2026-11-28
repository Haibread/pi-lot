import { realpathSync } from "node:fs";
import { delimiter, isAbsolute, relative } from "node:path";
import type { RpcCommand, RpcResponse } from "@earendil-works/pi-coding-agent";
import {
  type ContextUse,
  type Delivery,
  type HubCommand,
  type SessionStatus,
  type SessionSummary,
  truncateExcerpt,
  type WorkerEvent,
} from "@pi-lot/protocol";
import { SessionActivity } from "./activity.ts";
import type { Approvals } from "./approvals.ts";
import { log } from "./log.ts";
import { extensionArgs, writePiWrapper } from "./pi-wrapper.ts";
import { PiRpc, type PiRpcOptions } from "./rpc.ts";
import type { WorkerStore } from "./store.ts";
import { changedFiles, createWorktree } from "./worktrees.ts";

export const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];

export interface SessionsOptions {
  piBin: string;
  allowedDirs: string[];
  worktreeRoot: string;
  extensionPath: string;
  // Holds the `pi` wrapper put first on every session's PATH.
  binDir: string;
  approvals: Approvals;
  store: WorkerStore;
  emit: (event: WorkerEvent) => void;
  // False while activity should wait in memory rather than go to the link queue.
  canStream?: () => boolean;
  startPi?: (options: PiRpcOptions) => PiRpc;
}

interface Session {
  sessionId: string;
  // Null while the session is dormant: known, with its Pi transcript on disk, but no process.
  rpc: PiRpc | null;
  cwd: string;
  // The directory the hub asked for, symbolic links resolved, whose policy profile applies;
  // null when unknown, which gets the strictest profile.
  dir: string | null;
  label: string | null;
  readOnly: boolean;
  status: SessionStatus;
  baseCommit: string | null;
  activity: SessionActivity;
}

export function isWithin(dir: string, root: string): boolean {
  const rel = relative(root, dir);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function failure(response: RpcResponse): string | null {
  return response.success ? null : `${response.command}: ${response.error}`;
}

const DRAINING = "the workstation is restarting; send this again in a moment";

export class Sessions {
  #options: SessionsOptions;
  #roots: string[];
  #sessions = new Map<string, Session>();
  #stopping = false;
  #draining = false;

  // Sessions recorded by a previous run come back dormant; one that was mid-turn is reported
  // interrupted, since its turn died with the old process.
  constructor(options: SessionsOptions) {
    this.#options = options;
    writePiWrapper({
      dir: options.binDir,
      piBin: options.piBin,
      extensionPath: options.extensionPath,
    });
    this.#roots = options.allowedDirs
      .map((dir) => realpathOrNull(dir))
      .filter((dir): dir is string => dir !== null);
    for (const stored of options.store.sessions()) {
      if (stored.status === "exited") {
        continue;
      }
      this.#sessions.set(
        stored.sessionId,
        this.#session({
          sessionId: stored.sessionId,
          cwd: stored.cwd,
          dir: stored.dir,
          label: stored.label,
          readOnly: stored.readOnly,
          baseCommit: stored.baseCommit,
        }),
      );
      if (stored.status === "running") {
        options.store.setStatus(stored.sessionId, "idle");
        options.emit({
          type: "session.interrupted",
          body: { sessionId: stored.sessionId, reason: "the worker restarted during a turn" },
        });
      }
    }
  }

  list(): SessionSummary[] {
    return [...this.#sessions.values()].map(({ sessionId, cwd, status }) => ({
      sessionId,
      cwd,
      status,
    }));
  }

  running(): number {
    return [...this.#sessions.values()].filter((session) => session.status === "running").length;
  }

  resolveCwd(cwd: string): string | null {
    const real = realpathOrNull(cwd);
    if (real === null) {
      return null;
    }
    return this.#roots.some((root) => isWithin(real, root)) ? real : null;
  }

  async create(body: HubCommand<"session.create">["body"]) {
    const { sessionId } = body;
    if (this.#draining) {
      this.#error(sessionId, DRAINING);
      return;
    }
    if (this.#sessions.has(sessionId)) {
      log.debug("session.create.duplicate", { sessionId });
      return;
    }
    const requested = this.resolveCwd(body.cwd);
    if (requested === null) {
      log.warning("session.refused", { sessionId, cwd: body.cwd });
      this.#error(sessionId, `${body.cwd} is not inside an allowed directory`);
      return;
    }
    let cwd = requested;
    let baseCommit: string | null = null;
    if (!body.readOnly) {
      try {
        const worktree = await createWorktree({
          cwd: requested,
          root: this.#options.worktreeRoot,
          sessionId,
          baseBranch: body.baseBranch,
        });
        cwd = worktree?.cwd ?? requested;
        baseCommit = worktree?.commit ?? null;
      } catch (error) {
        log.error("worktree.failed", { sessionId, cwd: requested, error });
        this.#error(
          sessionId,
          `could not create a worktree for ${requested}: ${(error as Error).message}`,
        );
        return;
      }
    }
    const session = this.#session({
      sessionId,
      cwd,
      dir: requested,
      label: body.label ?? null,
      readOnly: body.readOnly === true,
      baseCommit,
    });
    this.#sessions.set(sessionId, session);
    this.#options.store.addSession({
      sessionId,
      cwd,
      dir: requested,
      label: session.label,
      readOnly: session.readOnly,
      status: "idle",
      baseCommit,
    });
    this.#spawn(session);
    log.info("session.started", { sessionId, cwd, readOnly: session.readOnly });
    this.#options.emit({ type: "session.started", body: { sessionId, cwd } });
    await this.#prompt(session, body.prompt);
  }

  async send(body: HubCommand<"session.send">["body"]) {
    const session = this.#live(body.sessionId);
    if (!session) {
      return;
    }
    if (this.#draining) {
      this.#error(body.sessionId, DRAINING);
      return;
    }
    if (session.rpc === null) {
      log.info("session.resumed", { sessionId: session.sessionId });
      this.#spawn(session);
    }
    await this.#prompt(session, body.text, body.delivery);
  }

  async abort(body: HubCommand<"session.abort">["body"]) {
    const session = this.#live(body.sessionId);
    if (!session) {
      return;
    }
    this.#options.approvals.cancelSession(body.sessionId);
    if (session.rpc === null) {
      return;
    }
    const response = await this.#command(session.sessionId, session.rpc, { type: "abort" });
    if (response && !response.success) {
      this.#error(body.sessionId, failure(response) ?? "unexpected response");
    }
  }

  // Refuses new work, then waits up to `timeoutMs` for every running turn to settle.
  async drain(timeoutMs: number): Promise<void> {
    this.#draining = true;
    const deadline = Date.now() + timeoutMs;
    while (this.running() > 0 && Date.now() < deadline) {
      await Bun.sleep(100);
    }
    log.info("sessions.drained", { stillRunning: this.running() });
  }

  async stopAll(): Promise<void> {
    this.#stopping = true;
    const stops: Promise<void>[] = [];
    for (const session of this.#sessions.values()) {
      session.activity.stop();
      if (session.status === "running") {
        this.#options.emit({
          type: "session.interrupted",
          body: { sessionId: session.sessionId, reason: "the worker stopped during a turn" },
        });
        this.#options.store.setStatus(session.sessionId, "idle");
      }
      if (session.rpc) {
        stops.push(session.rpc.stop());
      }
    }
    await Promise.all(stops);
  }

  #session(
    fields: Pick<Session, "sessionId" | "cwd" | "dir" | "label" | "readOnly" | "baseCommit">,
  ): Session {
    const session: Session = {
      ...fields,
      rpc: null,
      status: "idle",
      activity: new SessionActivity({
        sessionId: fields.sessionId,
        readOnlyTools: READ_ONLY_TOOLS,
        emit: this.#options.emit,
        canSend: this.#options.canStream ?? (() => true),
        changes: async () =>
          fields.baseCommit === null ? null : changedFiles(fields.cwd, fields.baseCommit),
        context: () => this.#context(session),
      }),
    };
    return session;
  }

  async #context(session: Session): Promise<ContextUse | null> {
    const stats = await session.rpc?.command({ type: "get_session_stats" });
    if (!stats?.success || stats.command !== "get_session_stats" || !stats.data.contextUsage) {
      return null;
    }
    const { tokens, contextWindow, percent } = stats.data.contextUsage;
    if (contextWindow < 1) {
      return null;
    }
    return {
      tokens: tokens === null ? null : Math.round(tokens),
      window: Math.round(contextWindow),
      percent,
    };
  }

  #spawn(session: Session): void {
    const args = ["--session-id", session.sessionId];
    if (session.readOnly) {
      args.push("--tools", READ_ONLY_TOOLS.join(","));
    }
    args.push(...extensionArgs(this.#options.extensionPath));
    if (session.label) {
      args.push("--name", session.label);
    }
    const gate = this.#options.approvals.register(session.sessionId, session.cwd, session.dir);
    const start = this.#options.startPi ?? PiRpc.start;
    const rpc = start({
      bin: this.#options.piBin,
      cwd: session.cwd,
      args,
      env: {
        PATH: [this.#options.binDir, process.env.PATH].filter(Boolean).join(delimiter),
        PI_LOT_APPROVAL_URL: gate.url,
        PI_LOT_APPROVAL_TOKEN: gate.token,
      },
    });
    session.rpc = rpc;
    rpc.onEvent((event) => {
      session.activity.observe(event);
      if (event.type === "agent_start") {
        this.#setStatus(session, "running");
      } else if (event.type === "agent_settled") {
        this.#setStatus(session, "idle");
        void session.activity.flush();
        void this.#reportFinished(session, rpc);
      }
    });
    void rpc.exited.then((code) => {
      this.#options.approvals.unregister(session.sessionId);
      if (this.#stopping) {
        return;
      }
      session.rpc = null;
      this.#setStatus(session, "exited");
      log.warning("session.exited", { sessionId: session.sessionId, code });
      this.#error(session.sessionId, `pi exited with code ${code}`);
    });
  }

  #setStatus(session: Session, status: SessionStatus): void {
    session.status = status;
    this.#options.store.setStatus(session.sessionId, status);
  }

  #live(sessionId: string): Session | null {
    const session = this.#sessions.get(sessionId);
    if (!session || session.status === "exited") {
      this.#error(sessionId, "no running session with this id");
      return null;
    }
    return session;
  }

  async #prompt(session: Session, message: string, delivery?: Delivery | undefined) {
    const rpc = session.rpc;
    if (rpc === null) {
      return;
    }
    const streamingBehavior =
      session.status === "running" && delivery === undefined ? "followUp" : delivery;
    const response = await this.#command(
      session.sessionId,
      rpc,
      streamingBehavior === undefined
        ? { type: "prompt", message }
        : { type: "prompt", message, streamingBehavior },
    );
    if (response === null) {
      return;
    }
    if (response.success && response.command === "prompt") {
      if (response.data.disposition !== "handled") {
        this.#setStatus(session, "running");
      }
      return;
    }
    this.#error(session.sessionId, failure(response) ?? "unexpected response");
  }

  async #reportFinished(session: Session, rpc: PiRpc) {
    const response = await this.#command(session.sessionId, rpc, {
      type: "get_last_assistant_text",
    });
    if (response === null) {
      return;
    }
    if (!response.success || response.command !== "get_last_assistant_text") {
      this.#error(session.sessionId, failure(response) ?? "unexpected response");
      return;
    }
    const stats = await this.#command(session.sessionId, rpc, { type: "get_session_stats" });
    const cost =
      stats?.success && stats.command === "get_session_stats" ? stats.data.cost : undefined;
    const excerpt = truncateExcerpt(response.data.text ?? "");
    log.info("session.finished", { sessionId: session.sessionId, chars: excerpt.length, cost });
    this.#options.emit({
      type: "session.finished",
      body: { sessionId: session.sessionId, excerpt, ...(cost === undefined ? {} : { cost }) },
    });
  }

  // Pi exiting mid-request rejects the command; the exit handler already reports the session
  // as errored, so the lost response is dropped.
  async #command(sessionId: string, rpc: PiRpc, command: RpcCommand): Promise<RpcResponse | null> {
    try {
      return await rpc.command(command);
    } catch (error) {
      log.debug("pi.command.dropped", { sessionId, type: command.type, error });
      return null;
    }
  }

  #error(sessionId: string, message: string) {
    this.#options.emit({ type: "session.error", body: { sessionId, message } });
  }
}
