// A real hub, with a scripted model, and real workers driving a fake Pi, on a free port.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hub, Registry, startServer, Terminals } from "@pi-lot/hub";
import { loadIdentity, type StoredGrant, Worker, WorkerStore } from "@pi-lot/worker";
import { Auth } from "../../hub/src/auth.ts";
import { Store } from "../../hub/src/store.ts";
import { Workstations } from "../../hub/src/workstations.ts";
import { scriptedAgent } from "../../hub/test/support.ts";

const FAKE_PI = join(import.meta.dir, "..", "..", "worker", "test", "fixtures", "fake-pi.ts");

export async function until(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error("condition not reached in time");
    }
    await Bun.sleep(25);
  }
}

export async function startTestHub() {
  const cleanups: Array<() => void | Promise<void>> = [];
  const registry = new Registry();
  const scripted = await scriptedAgent(registry);
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  const origin = `http://localhost:${port}`;
  const store = new Store(":memory:");
  const hub = new Hub({
    router: scripted.router,
    agent: scripted.agent,
    memory: scripted.memory,
    history: store,
  });
  const auth = new Auth({ store, origin, rpID: "localhost" });
  const workstations = new Workstations(store);
  const terminals = new Terminals({ store });
  const server = startServer({
    hub,
    auth,
    host: "127.0.0.1",
    port,
    publicOrigin: origin,
    workstations,
    terminals,
    link: store.link,
  });
  cleanups.push(() => {
    server.stop(true);
    store.close();
  });

  // `grants` are "always" grants the worker finds in its store, as if granted before a restart.
  const startWorker = (name: string, repo: string, grants: StoredGrant[] = []) => {
    const stateDir = mkdtempSync(join(tmpdir(), "pi-lot-browser-worker-"));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const seeded = new WorkerStore(join(stateDir, "worker.db"));
    for (const grant of grants) {
      seeded.addGrant(grant);
    }
    seeded.close();
    const identity = loadIdentity(stateDir);
    const worker = new Worker(
      {
        hubUrl: `ws://127.0.0.1:${port}/worker`,
        name,
        allowedDirs: [repo],
        piBin: FAKE_PI,
        worktreeDir: join(repo, ".worktrees"),
        stateDir,
        drainTimeoutSeconds: 5,
        logLevel: "warning",
        logFormat: "text",
      },
      "1.7.0",
      identity,
    );
    worker.start();
    cleanups.push(() => worker.stop());
    return { identity, worker };
  };

  return {
    hub,
    origin,
    port,
    auth,
    store,
    terminals,
    registry,
    router: scripted.router,
    workstations,
    script: scripted.script,
    startWorker,
    stop: async () => {
      for (const cleanup of cleanups.splice(0).reverse()) {
        await cleanup();
      }
    },
  };
}
