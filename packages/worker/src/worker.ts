import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HubCommand } from "@pi-lot/protocol";
import type { QueueChange } from "@pi-lot/protocol/link";
import { policyHash } from "@pi-lot/protocol/policy-hash";
import { Approvals } from "./approvals.ts";
import type { WorkerConfig } from "./config.ts";
import { HubConnection } from "./connection.ts";
import type { Identity } from "./identity.ts";
import { log } from "./log.ts";
import { WorkerPolicy } from "./policy-state.ts";
import { Sessions } from "./sessions.ts";
import { WorkerStore } from "./store.ts";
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

export function logQueueChange({ level, size, limit }: QueueChange): void {
  const fields = { size, limit };
  if (level === "full") {
    log.error("hub.queue.full", fields);
  } else if (level === "high") {
    log.warning("hub.queue.high", fields);
  } else {
    log.info("hub.queue.recovered", fields);
  }
}

// Past this many unacknowledged messages, a session's activity waits in memory instead.
export const STREAM_QUEUE_MAX = 100;

export class Worker {
  readonly store: WorkerStore;
  readonly policy: WorkerPolicy;
  readonly approvals: Approvals;
  readonly sessions: Sessions;
  readonly connection: HubConnection;
  readonly #drainTimeoutMs: number;
  #stopped = false;

  constructor(config: WorkerConfig, version: string, identity: Identity) {
    this.#drainTimeoutMs = config.drainTimeoutSeconds * 1000;
    this.store = new WorkerStore(join(config.stateDir, "worker.db"));
    this.store.link.onQueueChange = logQueueChange;
    this.policy = new WorkerPolicy({ name: config.name, store: this.store });
    const queue = this.store.link.queue("hub");
    this.connection = new HubConnection({
      url: config.hubUrl,
      code: identity.code,
      queue,
      hello: (nonce, lastReceived) => ({
        type: "worker.hello",
        body: {
          name: config.name,
          publicKey: identity.publicKey,
          signature: identity.signHello(nonce, config.name),
          allowedDirs: config.allowedDirs,
          piVersion: version,
          sessions: this.sessions.list(),
          approvals: this.approvals.pending(),
          grants: this.approvals.grants(),
          policy: this.policy.current,
          lastReceived,
        },
      }),
      onCommand: (command) => this.#handle(command),
    });
    this.approvals = new Approvals({
      policy: this.policy,
      currentBranch,
      grants: this.store,
      emit: (event) => this.connection.send(event),
    });
    this.sessions = new Sessions({
      piBin: config.piBin,
      allowedDirs: config.allowedDirs,
      worktreeRoot: config.worktreeDir,
      extensionPath: EXTENSION_PATH,
      binDir: join(config.stateDir, "bin"),
      approvals: this.approvals,
      store: this.store,
      emit: (event) => this.connection.send(event),
      canStream: () => this.connection.connected && queue.size() < STREAM_QUEUE_MAX,
    });
  }

  start(): void {
    this.approvals.start();
    this.connection.start();
  }

  // Lets running turns finish (refusing new work meanwhile), then stops. Turns still
  // running at the deadline are reported interrupted before the link closes.
  async drainAndStop(): Promise<void> {
    await this.sessions.drain(this.#drainTimeoutMs);
    await this.stop();
  }

  async stop(): Promise<void> {
    if (this.#stopped) {
      return;
    }
    this.#stopped = true;
    await this.sessions.stopAll();
    await Bun.sleep(50);
    this.connection.stop();
    await this.approvals.stop();
    this.store.close();
  }

  async #handle(command: HubCommand): Promise<void> {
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
      case "approval.revoke":
        this.approvals.revoke(command.body);
        break;
      case "policy.update": {
        const outcome = this.policy.update(command.body);
        if (outcome.applied) {
          this.approvals.policyChanged(outcome.previous, outcome.current);
          this.connection.send({ type: "policy.applied", body: outcome.current });
        } else {
          this.connection.send({
            type: "policy.refused",
            body: {
              version: command.body.version,
              to: policyHash(command.body.policy),
              reason: outcome.reason,
              changes: outcome.changes,
              current: outcome.current,
            },
          });
        }
        break;
      }
      default:
        log.debug("command.ignored", { type: command.type });
    }
  }
}
