// Drives Chromium, with its virtual WebAuthn authenticator, through the web interface of a
// real hub. Not named *.test.ts: `bun test` skips it, `task test:browser` runs it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type Browser, chromium, type Page } from "playwright-core";
import { startTestHub, until } from "./harness.ts";

let browser: Browser;
let page: Page;
let hub: Awaited<ReturnType<typeof startTestHub>>;
const repo = mkdtempSync(join(tmpdir(), "pi-lot-browser-repo-"));

beforeAll(async () => {
  hub = await startTestHub();
  browser = await chromium.launch();
  page = await (await browser.newContext()).newPage();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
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
    await page.getByRole("heading", { name: /dev-1.*asks to join/ }).waitFor();
    await page.getByText(identity.code, { exact: true }).first().waitFor();
    await page.getByRole("button", { name: "Approve dev-1 as Dev" }).click();
    await page.getByText("Workstations · 1 of 1 online").waitFor();
    expect(hub.registry.workers.get("dev-1")?.online).toBe(true);
  });

  test("an approval request is answered from the page", async () => {
    hub.script([
      fauxAssistantMessage(
        fauxToolCall("create_session", {
          workstation: "dev-1",
          cwd: repo,
          prompt: "bash: git push origin fix:main",
        }),
      ),
      fauxAssistantMessage("Started s-1."),
    ]);
    await page.getByPlaceholder("Message").fill("push the fix to main");
    await page.getByRole("button", { name: "Send" }).click();
    await page.getByText("git push origin fix:main").waitFor();
    await page.getByRole("button", { name: "Run once on dev-1" }).click();
    await page.getByText("git push origin fix:main").waitFor({ state: "detached" });
    await until(() => [...hub.registry.sessions.values()].every((s) => s.status === "idle"));
  });
});
