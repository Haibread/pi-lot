// Drives Chromium, with its virtual WebAuthn authenticator, through the web interface of a
// real hub. Not named *.test.ts: `bun test` skips it, `task test:browser` runs it.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type Browser, chromium, type Page } from "playwright-core";
import { startTestHub, until } from "./harness.ts";

// Each flow waits on a real hub, worker and browser; bun's 5 s default is too tight for CI.
setDefaultTimeout(20_000);

let browser: Browser;
let page: Page;
let hub: Awaited<ReturnType<typeof startTestHub>>;
const repo = mkdtempSync(join(tmpdir(), "pi-lot-browser-repo-"));

// A passkey device of its own for the page, as a phone or a security key would be.
async function addAuthenticator(target: Page, transport: "internal" | "usb"): Promise<void> {
  const cdp = await target.context().newCDPSession(target);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport,
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

beforeAll(async () => {
  hub = await startTestHub();
  browser = await chromium.launch();
  page = await (await browser.newContext()).newPage();
  await addAuthenticator(page, "internal");
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await hub?.stop();
  rmSync(repo, { recursive: true, force: true });
});

describe("the web interface in a real browser", () => {
  test("the setup link registers the first passkey and signs in", async () => {
    await page.goto(hub.origin);
    await page.getByText("Open the setup link").waitFor();
    // Pasted into the tab already open: only a hash change, no reload.
    await page.evaluate(`location.hash = "setup=${hub.auth.setupToken}"`);
    await page.getByRole("button", { name: "Register a passkey" }).click();
    await page.getByRole("button", { name: "Sign out" }).waitFor();
    expect(new URL(page.url()).hash).toBe("");
    expect(hub.auth.registered()).toBe(true);
  });

  test("signing out, then in again with the passkey", async () => {
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByRole("heading", { name: "Sign in" }).waitFor();
    await page.getByRole("button", { name: "Sign in with a passkey" }).click();
    await page.getByRole("button", { name: "Sign out" }).waitFor();
    await page.getByText("Connected", { exact: true }).waitFor();
  });

  test("a new workstation is approved from the page", async () => {
    const { identity } = hub.startWorker("dev-1", repo);
    await page
      .getByRole("link", { name: /Enrol dev-1/ })
      .first()
      .click();
    await page.getByRole("heading", { name: /dev-1.*asks to join/ }).waitFor();
    await page.getByText(identity.code, { exact: true }).first().waitFor();
    await page.getByRole("button", { name: "Approve dev-1 as Dev" }).click();
    await page.getByText("dev-1 is enrolled.").waitFor();
    await page.getByText("1 of 1 online").first().waitFor();
    expect(hub.registry.workers.get("dev-1")?.online).toBe(true);
  });

  test("a chat message starts a session on the workstation, and its end is announced", async () => {
    hub.script([
      fauxAssistantMessage(
        fauxToolCall("create_session", {
          workstation: "dev-1",
          cwd: repo,
          prompt: "list the files",
        }),
      ),
      fauxAssistantMessage("Started s-1."),
    ]);
    await page.getByRole("button", { name: /Hub chat/ }).click();
    await page.getByPlaceholder("Message").fill("list the files of the repo");
    await page.getByRole("button", { name: "Send" }).click();
    await page.getByText("Started s-1.").waitFor();
    await page.getByText(/Session s-\S+ on dev-1 finished/).waitFor();
    await page.keyboard.press("Escape");
    await until(() => [...hub.registry.sessions.values()].every((s) => s.status === "idle"));
  });

  test("the sections are reached from the header, the rail and the phone's tab bar", async () => {
    const sessionId = [...hub.registry.sessions.keys()][0] ?? "";
    const sections = page.getByRole("navigation", { name: "Sections" });
    await sections.getByRole("link", { name: "Overview" }).click();
    await page.getByRole("heading", { name: "Overview", level: 1 }).waitFor();
    await sections.getByRole("link", { name: "Machines" }).click();
    await page.getByRole("heading", { name: "Machines", level: 1 }).waitFor();
    await page
      .getByRole("navigation", { name: "Needs you and workstations" })
      .getByRole("link", { name: new RegExp(sessionId) })
      .click();
    await page.getByRole("heading", { name: sessionId, level: 1 }).waitFor();

    await page.getByRole("button", { name: /Hub chat/ }).click();
    await page.getByRole("heading", { name: "Hub chat" }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("heading", { name: "Hub chat" }).waitFor({ state: "detached" });

    await page.setViewportSize({ width: 390, height: 844 });
    await sections.getByRole("link", { name: "Machines" }).click();
    await page.getByRole("heading", { name: "Machines", level: 1 }).waitFor();
    await sections.getByRole("link", { name: "Overview" }).click();
    await page.getByRole("heading", { name: "Overview", level: 1 }).waitFor();
    await sections.getByRole("link", { name: "Live" }).click();
    await page.getByRole("heading", { name: sessionId, level: 1 }).waitFor();
    await page.setViewportSize({ width: 1280, height: 720 });
  });

  test("a message steers the followed session from Live", async () => {
    await page.getByLabel(/Message to/).fill("rerun the tests");
    await page.getByRole("button", { name: "Steer" }).click();
    await page.getByText(/echo: rerun the tests/).waitFor();
  });

  test("Live shows a session's tool calls, its text, where it runs and its context use", async () => {
    const project = join(repo, "project");
    mkdirSync(project);
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    };
    Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: project, env });
    Bun.spawnSync(["git", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: project, env });
    const known = new Set(hub.registry.sessions.keys());
    hub.script([
      fauxAssistantMessage(
        fauxToolCall("create_session", {
          workstation: "dev-1",
          cwd: project,
          prompt: "write: notes.txt",
          label: "notes",
        }),
      ),
      fauxAssistantMessage("Started the notes."),
    ]);
    await page.getByRole("button", { name: /Hub chat/ }).click();
    await page.getByPlaceholder("Message", { exact: true }).fill("take notes");
    await page.getByRole("button", { name: "Send" }).click();
    await page.getByText("Started the notes.").waitFor();
    await page.keyboard.press("Escape");
    let sessionId = "";
    await until(() => {
      sessionId = [...hub.registry.sessions.keys()].find((id) => !known.has(id)) ?? "";
      return sessionId !== "";
    });
    await page.evaluate(`location.hash = "live/${sessionId}"`);
    await page.getByRole("heading", { name: "notes", level: 1 }).waitFor();

    const stream = page.getByRole("tabpanel", { name: "Stream" });
    await stream.locator(".ev", { hasText: "notes.txt" }).getByText("write").waitFor();
    await stream.getByText("Wrote 3 lines to notes.txt").first().waitFor();
    await stream.getByText("wrote notes.txt", { exact: true }).waitFor();
    const where = page.getByRole("tabpanel", { name: "Where" });
    await where.getByText("dev-1", { exact: true }).waitFor();
    await page.getByText("Context of 200k").waitFor();
    await page.getByText("21%").waitFor();
  });

  test("Overview's session rows show the turn's elapsed time and the context use", async () => {
    await page.evaluate(`location.hash = "overview"`);
    const row = page.locator(".ovs .row", { hasText: "notes" });
    await row
      .locator(".c-el")
      .getByText(/^\d+ (s|min)$/)
      .waitFor();
    await row.locator(".c-cx").getByText("21%").waitFor();
  });

  test("a terminal token is created with a passkey, shown once, and revoking it disconnects the terminal", async () => {
    await page.evaluate(`location.hash = "workstations"`);
    await page.getByRole("button", { name: "Create a token" }).click();
    await page.getByLabel("Terminal name").fill("laptop");
    await page.getByRole("button", { name: "Create with a passkey" }).click();
    const token = (await page.locator(".token").textContent()) ?? "";
    expect(token).toStartWith("pilot_t_");
    expect(hub.terminals.list().map((t) => t.name)).toEqual(["laptop"]);

    const terminal = new WebSocket(`ws://127.0.0.1:${hub.port}/terminal`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const closed = new Promise<number>((resolve) =>
      terminal.addEventListener("close", (event) => resolve(event.code)),
    );
    await new Promise((resolve) => terminal.addEventListener("open", resolve));
    await page.getByRole("button", { name: "Done" }).click();
    await page.evaluate(`location.hash = "overview"`);
    await page.evaluate(`location.hash = "workstations"`);
    const rows = page.locator('[aria-labelledby="h-tm"] .row:not(.row-head)');
    await rows.first().getByText("connected").waitFor();
    expect(await page.locator(".token").count()).toBe(0);

    await rows
      .first()
      .getByRole("button", { name: /Revoke the token of laptop/ })
      .click();
    await page.getByRole("button", { name: "Revoke token" }).click();
    expect(await closed).toBe(4403);
    await until(() => hub.terminals.list().length === 0);
    await rows.first().waitFor({ state: "detached" });
  });
});

describe("a hub without authentication, for development", () => {
  test("opens with no passkey, says so, and offers no sign-out nor token", async () => {
    const devHub = await startTestHub({ devNoAuth: true });
    const devPage = await (await browser.newContext()).newPage();
    try {
      devHub.script([fauxAssistantMessage("All quiet.")]);
      await devPage.goto(devHub.origin);
      await devPage.getByRole("status").getByText("Dev · no sign-in").waitFor();
      await devPage.getByText("Connected", { exact: true }).waitFor();
      expect(await devPage.getByRole("button", { name: "Sign out" }).count()).toBe(0);
      await devPage.evaluate(`location.hash = "workstations"`);
      await devPage.getByText("a terminal connects with no token").waitFor();
      expect(await devPage.getByRole("button", { name: "Create a token" }).count()).toBe(0);
    } finally {
      await devPage.context().close();
      await devHub.stop();
    }
  });

  test("framed by another page, it shows nothing to click and opens no connection", async () => {
    const devHub = await startTestHub({ devNoAuth: true });
    const attacker = await (await browser.newContext()).newPage();
    const sockets: string[] = [];
    attacker.on("websocket", (socket) => sockets.push(socket.url()));
    try {
      await attacker.setContent(`<iframe src="${devHub.origin}/#workstations"></iframe>`);
      const frame = attacker.frameLocator("iframe");
      await frame.getByText("pi-lot opens in a tab of its own").waitFor();
      await Bun.sleep(500);
      expect(await frame.getByRole("button").count()).toBe(0);
      expect(sockets).toEqual([]);
    } finally {
      await attacker.context().close();
      await devHub.stop();
    }
  });
});
