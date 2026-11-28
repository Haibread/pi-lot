// Runs the hub behind Caddy, with deploy/Caddyfile and Caddy's internal CA. Not named
// *.test.ts: `bun test` skips it, `task test:proxy` runs it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hub, Registry, startServer, Terminals } from "@pi-lot/hub";
import { Auth } from "../../hub/src/auth.ts";
import { Store } from "../../hub/src/store.ts";
import { Workstations } from "../../hub/src/workstations.ts";
import { SoftPasskey } from "../../hub/test/authenticator.ts";
import { scriptedAgent } from "../../hub/test/support.ts";

const root = join(import.meta.dir, "..", "..", "..");
const WORKER = join(root, "packages", "worker", "src", "main.ts");
const TERMINAL = join(root, "packages", "terminal", "src", "main.ts");

function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  return port;
}

async function until(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error("condition not reached in time");
    }
    await Bun.sleep(50);
  }
}

const work = mkdtempSync(join(tmpdir(), "pi-lot-proxy-"));
const hubPort = freePort();
const proxyPort = freePort();
const origin = `https://localhost:${proxyPort}`;
const store = new Store(":memory:");
const auth = new Auth({ store, origin, rpID: "localhost" });
const workstations = new Workstations(store);
const terminals = new Terminals({ store });
let server: ReturnType<typeof startServer>;
let caddy: Bun.Subprocess;
let worker: Bun.Subprocess;
let ca: string;

beforeAll(async () => {
  const scripted = await scriptedAgent(new Registry());
  server = startServer({
    hub: new Hub({ router: scripted.router, agent: scripted.agent, memory: scripted.memory }),
    auth,
    host: "127.0.0.1",
    port: hubPort,
    publicOrigin: origin,
    workstations,
    terminals,
    link: store.link,
  });

  // The test only adds what a production host would not want: no admin endpoint, no port 80
  // redirect listener, and no installing of Caddy's root certificate in the system trust store.
  const caddyfile = join(work, "Caddyfile");
  writeFileSync(
    caddyfile,
    `{\n\tadmin off\n\tskip_install_trust\n\tauto_https disable_redirects\n}\nimport ${join(root, "deploy", "Caddyfile")}\n`,
  );
  const dataHome = join(work, "data");
  caddy = Bun.spawn(["caddy", "run", "--config", caddyfile, "--adapter", "caddyfile"], {
    env: {
      ...process.env,
      XDG_DATA_HOME: dataHome,
      XDG_CONFIG_HOME: join(work, "config"),
      PI_LOT_SITE: `localhost:${proxyPort}`,
      PI_LOT_UPSTREAM: `127.0.0.1:${hubPort}`,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  ca = join(dataHome, "caddy", "pki", "authorities", "local", "root.crt");
  await until(() => {
    try {
      return readFileSync(ca).length > 0;
    } catch {
      return false;
    }
  });
  let ready = false;
  await until(() => {
    fetch(origin, tlsOptions()).then(
      () => {
        ready = true;
      },
      () => {},
    );
    return ready;
  });
}, 60_000);

afterAll(() => {
  worker?.kill();
  caddy?.kill();
  server?.stop(true);
  store.close();
  rmSync(work, { recursive: true, force: true });
});

const tlsOptions = () => ({ tls: { ca: readFileSync(ca, "utf8") } });

async function post(path: string, body: unknown): Promise<Response> {
  return fetch(new URL(path, origin), {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    ...tlsOptions(),
  });
}

async function signIn(): Promise<Response> {
  const setupToken = auth.setupToken ?? "";
  const options = (await (await post("/auth/register/options", { setupToken })).json()) as {
    challenge: string;
  };
  return post("/auth/register", {
    setupToken,
    response: new SoftPasskey(origin).register(options),
  });
}

function connect(headers: Record<string, string>): Promise<"open" | "refused"> {
  return new Promise((resolve) => {
    const socket = new WebSocket(`wss://localhost:${proxyPort}/client`, {
      headers,
      ...tlsOptions(),
    } as never);
    socket.onopen = () => {
      socket.close();
      resolve("open");
    };
    socket.onerror = () => resolve("refused");
  });
}

describe("the hub behind Caddy over https", () => {
  test("serves the web interface", async () => {
    const response = await fetch(origin, tlsOptions());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
  });

  let cookie = "";
  test("signing in sets a Secure session cookie", async () => {
    const response = await signIn();
    expect(response.status).toBe(204);
    const setCookie = response.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("; Secure");
    cookie = setCookie.split(";")[0] ?? "";
  });

  test("the /client WebSocket needs the hub's origin and a session", async () => {
    expect(await connect({ Origin: origin, Cookie: cookie })).toBe("open");
    expect(await connect({ Origin: "https://evil.example", Cookie: cookie })).toBe("refused");
    expect(await connect({ Origin: origin })).toBe("refused");
  });

  test("a worker reaches /worker through wss://", async () => {
    const piBin = join(work, "pi");
    writeFileSync(piBin, "#!/bin/sh\necho 1.7.0\n", { mode: 0o755 });
    worker = Bun.spawn(["bun", WORKER], {
      env: {
        ...process.env,
        NODE_EXTRA_CA_CERTS: ca,
        PI_LOT_HUB_URL: `wss://localhost:${proxyPort}/worker`,
        PI_LOT_WORKER_NAME: "behind-caddy",
        PI_LOT_ALLOWED_DIRS: work,
        PI_LOT_PI_BIN: piBin,
        PI_LOT_WORKER_STATE_DIR: join(work, "worker-state"),
        PI_LOT_WORKTREE_DIR: join(work, "worktrees"),
        PI_LOT_LOG_LEVEL: "warning",
      },
      stdout: "ignore",
      stderr: "inherit",
    });
    await until(() => workstations.list().some((w) => w.name === "behind-caddy"));
  }, 30_000);

  test("the terminal client reaches /terminal through wss://, its token in a header", async () => {
    const created = terminals.create("behind-caddy", "proxy-passkey");
    if (!created.ok) {
      throw new Error(created.error);
    }
    const terminal = Bun.spawn(["bun", TERMINAL, "list"], {
      env: {
        ...process.env,
        NODE_EXTRA_CA_CERTS: ca,
        PI_LOT_PUBLIC_URL: origin,
        PI_LOT_TERMINAL_TOKEN: created.token,
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    expect(await terminal.exited).toBe(0);
    expect(await new Response(terminal.stdout).text()).toBe("No session.\n");
    expect(terminals.list()[0]?.lastUsedAt).not.toBeNull();
  }, 30_000);
});
