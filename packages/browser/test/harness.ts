// A real hub, with a scripted model, and real workers driving a fake Pi, on a free port.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hub, Registry, startServer, Terminals } from "@pi-lot/hub";
import { loadIdentity, Worker } from "@pi-lot/worker";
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

export async function startTestHub(options: { devNoAuth?: boolean } = {}) {
  const cleanups: Array<() => void | Promise<void>> = [];
  const registry = new Registry();
  const scripted = await scriptedAgent(registry);
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  // Without authentication the hub serves its public URL's host only, which the page opens.
  const origin = `http://${options.devNoAuth ? "127.0.0.1" : "localhost"}:${port}`;
  const store = new Store(":memory:");
  const hub = new Hub({
    registry: scripted.registry,
    agent: scripted.agent,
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
    devNoAuth: options.devNoAuth ?? false,
  });
  cleanups.push(() => {
    server.stop(true);
    store.close();
  });

  const startWorker = (name: string, repo: string) => {
    const stateDir = mkdtempSync(join(tmpdir(), "pi-lot-browser-worker-"));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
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
