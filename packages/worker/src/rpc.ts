import type {
  JsonAgentSessionEvent,
  RpcCommand,
  RpcResponse,
} from "@earendil-works/pi-coding-agent";
import type { Subprocess } from "bun";
import { log } from "./log.ts";

export interface PiRpcOptions {
  bin: string;
  cwd: string;
  args: string[];
  env?: Record<string, string>;
}

type Pending = { resolve: (response: RpcResponse) => void; reject: (error: Error) => void };
type EventListener = (event: JsonAgentSessionEvent) => void;

const STOP_GRACE_MS = 5000;

// Splits on LF only: a generic line reader also breaks on U+2028/U+2029, which are
// valid inside JSON strings and would corrupt records (see Pi's RPC framing rules).
export async function* jsonlRecords(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (line.length > 0) {
        yield line;
      }
      newline = buffer.indexOf("\n");
    }
  }
  buffer += decoder.decode();
  if (buffer.trim().length > 0) {
    yield buffer;
  }
}

export class PiRpc {
  readonly exited: Promise<number>;
  #proc: Subprocess<"pipe", "pipe", "pipe">;
  #pending = new Map<string, Pending>();
  #listeners = new Set<EventListener>();
  #nextId = 0;

  private constructor(proc: Subprocess<"pipe", "pipe", "pipe">) {
    this.#proc = proc;
    this.exited = proc.exited.then((code) => {
      for (const pending of this.#pending.values()) {
        pending.reject(new Error(`pi exited with code ${code}`));
      }
      this.#pending.clear();
      return code;
    });
    void this.#readStdout();
    void this.#readStderr();
  }

  static start(options: PiRpcOptions): PiRpc {
    const cmd = [options.bin, "--mode", "rpc", ...options.args];
    log.debug("pi.spawn", { cmd, cwd: options.cwd });
    const proc = Bun.spawn(cmd, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    return new PiRpc(proc);
  }

  get pid(): number {
    return this.#proc.pid;
  }

  onEvent(listener: EventListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  command(command: RpcCommand): Promise<RpcResponse> {
    const id = `w${this.#nextId++}`;
    const promise = new Promise<RpcResponse>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
    });
    this.#proc.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
    this.#proc.stdin.flush();
    log.debug("pi.command", { pid: this.pid, id, type: command.type });
    return promise;
  }

  async stop(): Promise<void> {
    this.#proc.stdin.end();
    const timeout = setTimeout(() => this.#proc.kill("SIGKILL"), STOP_GRACE_MS);
    try {
      await this.exited;
    } finally {
      clearTimeout(timeout);
    }
  }

  async #readStdout(): Promise<void> {
    for await (const line of jsonlRecords(this.#proc.stdout)) {
      let record: { type?: unknown; id?: unknown };
      try {
        record = JSON.parse(line);
      } catch {
        log.warning("pi.stdout.unparsable", { pid: this.pid, line: line.slice(0, 200) });
        continue;
      }
      if (record.type === "response" && typeof record.id === "string") {
        const pending = this.#pending.get(record.id);
        if (pending) {
          this.#pending.delete(record.id);
          pending.resolve(record as RpcResponse);
        }
        continue;
      }
      for (const listener of this.#listeners) {
        listener(record as JsonAgentSessionEvent);
      }
    }
  }

  async #readStderr(): Promise<void> {
    for await (const line of jsonlRecords(this.#proc.stderr)) {
      log.debug("pi.stderr", { pid: this.pid, line });
    }
  }
}
