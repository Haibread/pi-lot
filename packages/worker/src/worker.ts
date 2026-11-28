import { fileURLToPath } from "node:url";
import type { HubCommand } from "@pi-lot/protocol";
import { Approvals } from "./approvals.ts";
import type { WorkerConfig } from "./config.ts";
import { HubConnection } from "./connection.ts";
import type { Identity } from "./identity.ts";
import { log } from "./log.ts";
import { DEV_DEFAULT_POLICY } from "./policy.ts";
import { Sessions } from "./sessions.ts";
import { currentBranch } from "./worktrees.ts";

export const EXTENSION_PATH = fileURLToPath(import.meta.resolve("@pi-lot/extension"));

export async function piVersion(bin: string): Promise<string> {
  const proc = Bun.spawn([bin, "--version"], { stdout: "pipe", stderr: "ignore" });
  const out = (await new Response(proc.stdout).text()).trim();
  if ((await proc.exited) !== 0 || out.length === 0) {
    throw new Error(`${bin} --version failed`);
  }
  return out;
}

export class Worker {
  readonly approvals: Approvals;
  readonly sessions: Sessions;
  readonly connection: HubConnection;

  constructor(config: WorkerConfig, version: string, identity: Identity) {
    this.approvals = new Approvals({
      policy: DEV_DEFAULT_POLICY,
      currentBranch,
      emit: (event) => this.connection.send(event),
    });
    this.sessions = new Sessions({
      piBin: config.piBin,
      allowedDirs: config.allowedDirs,
      worktreeRoot: config.worktreeDir,
      extensionPath: EXTENSION_PATH,
      approvals: this.approvals,
      emit: (event) => this.connection.send(event),
    });
    this.connection = new HubConnection({
      url: config.hubUrl,
      code: identity.code,
      hello: (nonce) => ({
        type: "worker.hello",
        body: {
          name: config.name,
          publicKey: identity.publicKey,
          signature: identity.signHello(nonce, config.name),
          allowedDirs: config.allowedDirs,
          piVersion: version,
          sessions: this.sessions.list(),
        },
      }),
      onCommand: (command) => void this.#handle(command),
    });
  }

  start(): void {
    this.approvals.start();
    this.connection.start();
  }

  async stop(): Promise<void> {
    this.connection.stop();
    await this.sessions.stopAll();
    await this.approvals.stop();
  }

  async #handle(command: HubCommand): Promise<void> {
    try {
      switch (command.type) {
        case "session.create":
          await this.sessions.create(command.body);
          break;
        case "session.send":
          await this.sessions.send(command.body);
          break;
        case "session.abort":
          await this.sessions.abort(command.body);
          break;
        case "approval.answer":
          this.approvals.answer(command.body);
          break;
      }
    } catch (error) {
      log.error("command.failed", { type: command.type, error });
    }
  }
}
