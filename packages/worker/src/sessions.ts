import { realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import type { RpcResponse } from "@earendil-works/pi-coding-agent";
import {
  type Delivery,
  type HubCommand,
  type SessionStatus,
  type SessionSummary,
  truncateExcerpt,
  type WorkerEvent,
} from "@pi-lot/protocol";
import { log } from "./log.ts";
import { PiRpc, type PiRpcOptions } from "./rpc.ts";

export const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];

export interface SessionsOptions {
  piBin: string;
  allowedDirs: string[];
  emit: (event: WorkerEvent) => void;
  startPi?: (options: PiRpcOptions) => PiRpc;
}

interface Session {
  rpc: PiRpc;
  cwd: string;
  status: SessionStatus;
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

export class Sessions {
  #options: SessionsOptions;
  #roots: string[];
  #sessions = new Map<string, Session>();
  #stopping = false;

  constructor(options: SessionsOptions) {
    this.#options = options;
    this.#roots = options.allowedDirs
      .map((dir) => realpathOrNull(dir))
      .filter((dir): dir is string => dir !== null);
  }

  list(): SessionSummary[] {
    return [...this.#sessions].map(([sessionId, { cwd, status }]) => ({ sessionId, cwd, status }));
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
    if (this.#sessions.has(sessionId)) {
      this.#error(sessionId, "a session with this id already exists");
      return;
    }
    const cwd = this.resolveCwd(body.cwd);
    if (cwd === null) {
      log.warning("session.refused", { sessionId, cwd: body.cwd });
      this.#error(sessionId, `${body.cwd} is not inside an allowed directory`);
      return;
    }
    const args = ["--tools", READ_ONLY_TOOLS.join(","), "--no-approve"];
    if (body.label) {
      args.push("--name", body.label);
    }
    const start = this.#options.startPi ?? PiRpc.start;
    const rpc = start({ bin: this.#options.piBin, cwd, args });
    const session: Session = { rpc, cwd, status: "idle" };
    this.#sessions.set(sessionId, session);
    rpc.onEvent((event) => {
      if (event.type === "agent_start") {
        session.status = "running";
      } else if (event.type === "agent_settled") {
        session.status = "idle";
        void this.#reportFinished(sessionId, rpc);
      }
    });
    void rpc.exited.then((code) => {
      session.status = "exited";
      if (!this.#stopping) {
        log.warning("session.exited", { sessionId, code });
        this.#error(sessionId, `pi exited with code ${code}`);
      }
    });
    log.info("session.started", { sessionId, cwd, pid: rpc.pid });
    this.#options.emit({ type: "session.started", body: { sessionId, cwd } });
    await this.#prompt(sessionId, session, body.prompt);
  }

  async send(body: HubCommand<"session.send">["body"]) {
    const session = this.#sessions.get(body.sessionId);
    if (!session || session.status === "exited") {
      this.#error(body.sessionId, "no running session with this id");
      return;
    }
    await this.#prompt(body.sessionId, session, body.text, body.delivery);
  }

  async stopAll(): Promise<void> {
    this.#stopping = true;
    await Promise.all([...this.#sessions.values()].map(({ rpc }) => rpc.stop()));
  }

  async #prompt(
    sessionId: string,
    session: Session,
    message: string,
    delivery?: Delivery | undefined,
  ) {
    const streamingBehavior =
      session.status === "running" && delivery === undefined ? "followUp" : delivery;
    const response = await session.rpc.command(
      streamingBehavior === undefined
        ? { type: "prompt", message }
        : { type: "prompt", message, streamingBehavior },
    );
    if (response.success && response.command === "prompt") {
      if (response.data.disposition !== "handled") {
        session.status = "running";
      }
      return;
    }
    this.#error(sessionId, failure(response) ?? "unexpected response");
  }

  async #reportFinished(sessionId: string, rpc: PiRpc) {
    const response = await rpc.command({ type: "get_last_assistant_text" });
    if (!response.success || response.command !== "get_last_assistant_text") {
      this.#error(sessionId, failure(response) ?? "unexpected response");
      return;
    }
    const excerpt = truncateExcerpt(response.data.text ?? "");
    log.info("session.finished", { sessionId, chars: excerpt.length });
    this.#options.emit({ type: "session.finished", body: { sessionId, excerpt } });
  }

  #error(sessionId: string, message: string) {
    this.#options.emit({ type: "session.error", body: { sessionId, message } });
  }
}
