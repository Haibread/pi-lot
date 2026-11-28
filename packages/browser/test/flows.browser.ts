// Drives Chromium, with its virtual WebAuthn authenticator, through the web interface of a
// real hub. Not named *.test.ts: `bun test` skips it, `task test:browser` runs it.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type Browser, chromium, type Page } from "playwright-core";
import { PolicyFile } from "../../hub/src/policy.ts";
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

  test("the workstation list shows each queue's size", async () => {
    await page
      .getByRole("navigation", { name: "Sections" })
      .getByRole("link", { name: "Machines" })
      .click();
    await page.getByText("0 out · 0 in").first().waitFor();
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
    await page.getByRole("button", { name: /Hub chat/ }).click();
    await page.getByPlaceholder("Message").fill("push the fix to main");
    await page.getByRole("button", { name: "Send" }).click();
    await page.getByText("Started s-1.").waitFor();
    await page.keyboard.press("Escape");
    await page
      .getByRole("link", { name: /push to a protected branch/ })
      .first()
      .click();
    await page.getByText("git push origin fix:main", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Run once on dev-1" }).click();
    await page.getByText(/was approved/).waitFor();
    await until(() => [...hub.registry.sessions.values()].every((s) => s.status === "idle"));
  });

  test("the sections are reached from the header, the rail and the phone's tab bar", async () => {
    const sessionId = [...hub.registry.sessions.keys()][0] ?? "";
    const sections = page.getByRole("navigation", { name: "Sections" });
    await sections.getByRole("link", { name: "Overview" }).click();
    await page.getByRole("heading", { name: "Overview", level: 1 }).waitFor();
    await sections.getByRole("link", { name: "Machines" }).click();
    await page.getByRole("heading", { name: "Machines", level: 1 }).waitFor();
    await sections.getByRole("link", { name: "Approvals" }).click();
    await page.getByText("Nothing waits for your approval.").waitFor();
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
    await sections.getByRole("link", { name: "Approvals" }).click();
    await page.getByRole("link", { name: "Close, decide later" }).click();
    await page.getByRole("heading", { name: "Overview", level: 1 }).waitFor();
    await sections.getByRole("link", { name: "Live" }).click();
    await page.getByRole("heading", { name: sessionId, level: 1 }).waitFor();
    await page.setViewportSize({ width: 1280, height: 720 });
  });

  test("a reloaded page shows the earlier chat", async () => {
    await page.reload();
    await page.getByRole("button", { name: /Hub chat/ }).click();
    await page.getByText("Started s-1.").waitFor();
    await page.getByText("push the fix to main").waitFor();
    await page.keyboard.press("Escape");
  });

  test("a rating on a hub reply is kept across a reload", async () => {
    await page.getByRole("button", { name: /Hub chat/ }).click();
    await page.getByRole("button", { name: "Bad reply" }).first().click();
    await page.getByPlaceholder("Comment (optional)").fill("not what I meant");
    await page.getByRole("button", { name: "Save" }).click();
    await page.reload();
    await page.getByRole("button", { name: /Hub chat/ }).click();
    await page.getByRole("button", { name: "Bad reply", pressed: true }).first().waitFor();
    await page.getByPlaceholder("Comment (optional)").first().waitFor();
    await page.keyboard.press("Escape");
  });

  test("a message steers the followed session from Live", async () => {
    await page.getByLabel(/Message to/).fill("rerun the tests");
    await page.getByRole("button", { name: "Steer" }).click();
    await page.getByText(/echo: rerun the tests/).waitFor();
  });

  test("Live shows a session's tool calls, its text and the files it changed", async () => {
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
    const changes = page.getByRole("tabpanel", { name: "Changes" });
    await changes.getByText("notes.txt", { exact: true }).waitFor();
    await changes.getByText("1 file", { exact: true }).waitFor();
    await changes.getByText("+3").first().waitFor();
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

  test("a workstation's always grant is listed on Machines and revoked from there", async () => {
    const { identity, worker } = hub.startWorker("dev-2", repo, [
      {
        ruleId: "docker-run",
        description: "run a docker container",
        grantedAt: "2026-11-28T10:00:00.000Z",
      },
    ]);
    await until(() => hub.workstations.list().some((w) => w.publicKey === identity.publicKey));
    hub.workstations.decide(identity.publicKey, "approve");
    await page.evaluate(`location.hash = "workstations"`);
    const revoke = page.getByRole("button", {
      name: "Revoke run a docker container on dev-2, Always",
    });
    await revoke.click();
    await page.getByText("No rule is allowed without asking.").waitFor();
    expect(worker.store.grants()).toEqual([]);
  });

  test("a loosening policy waits on Overview and applies after the owner's passkey", async () => {
    const { identity, worker } = hub.startWorker("dev-4", repo);
    await until(() => hub.workstations.list().some((w) => w.publicKey === identity.publicKey));
    hub.workstations.decide(identity.publicKey, "approve");
    await until(() => hub.registry.workers.get("dev-4")?.online === true);
    const docker = { id: "docker", command: "docker", description: "run docker" };
    hub.hub.policies.configure(
      PolicyFile.parse({ workstations: { "dev-4": { rules: [docker] } } }),
      [],
      "v1",
    );
    await until(() => worker.policy.current.policy.base.rules.length === 1);

    hub.hub.policies.configure(PolicyFile.parse({}), [], "v2");
    await page.evaluate(`location.hash = "overview"`);
    await page
      .getByRole("link", { name: /Loosen the policy of dev-4/ })
      .first()
      .click();
    await page.getByText("`docker` (run docker) no longer asks.").waitFor();
    expect(worker.policy.current.policy.base.rules).toHaveLength(1);
    await page.getByRole("button", { name: "Loosen the policy of dev-4" }).click();
    await until(() => worker.policy.current.policy.base.rules.length === 0);
    await page.getByText("No policy change waits for dev-4.").waitFor();
  });

  test("a widening change the agent proposes waits on Overview and applies after the owner's passkey", async () => {
    const proposed = hub.hub.proposals.propose({ kind: "terminal.create", name: "laptop-work" });
    if (!proposed.ok) {
      throw new Error(proposed.error);
    }
    await page.evaluate(`location.hash = "overview"`);
    await page
      .getByRole("link", { name: /Create a terminal token named laptop-work/ })
      .first()
      .click();
    await page.getByText("whoever holds the token follows and messages your sessions").waitFor();
    const terminals = () => hub.store.terminals().filter((t) => t.name === "laptop-work");
    expect(terminals()).toEqual([]);
    await page.getByRole("button", { name: "Apply with your passkey" }).click();
    await page.getByText(/^pilot_t_/).waitFor();
    expect(terminals()).toHaveLength(1);
    await page.getByRole("button", { name: "Done" }).click();
    await page.getByText("Applied.").waitFor();
    expect(await page.getByText(/^pilot_t_/).count()).toBe(0);
    for (const terminal of terminals()) {
      hub.terminals.revoke(terminal.id);
    }
  });

  test("a request left waiting for an offline workstation shows on Overview and is cancelled there", async () => {
    const { identity, worker } = hub.startWorker("dev-3", repo);
    await until(() => hub.workstations.list().some((w) => w.publicKey === identity.publicKey));
    hub.workstations.decide(identity.publicKey, "approve");
    await until(() => hub.registry.workers.get("dev-3")?.online === true);
    await worker.stop();
    await until(() => hub.registry.workers.get("dev-3")?.online === false);
    hub.script([
      fauxAssistantMessage(
        fauxToolCall("create_session", {
          workstation: "dev-3",
          cwd: repo,
          prompt: "run the benchmarks",
          label: "bench",
          urgency: "background",
        }),
      ),
      fauxAssistantMessage("It waits for dev-3."),
    ]);
    await page.evaluate(`location.hash = "overview"`);
    await page.getByRole("button", { name: /Hub chat/ }).click();
    await page.getByPlaceholder("Message").fill("run the benchmarks on dev-3 when it is back");
    await page.getByRole("button", { name: "Send" }).click();
    await page.getByText("It waits for dev-3.").first().waitFor();
    await page.keyboard.press("Escape");
    const section = page.getByRole("region", { name: "Waiting for a workstation" });
    await section.getByText("bench", { exact: true }).waitFor();
    await section.getByRole("button", { name: "Cancel bench, waiting for dev-3" }).click();
    await section.waitFor({ state: "detached" });
    expect(hub.router.waiting.list()).toEqual([]);
  });

  test("a second passkey is added from Machines, then removed, and never the last one", async () => {
    await page.evaluate(`location.hash = "workstations"`);
    const passkeys = page.locator('[aria-labelledby="h-pk"] .row:not(.row-head)');
    await passkeys.first().getByText("signed in here").waitFor();
    expect(await passkeys.count()).toBe(1);
    expect(
      await passkeys
        .first()
        .getByRole("button", { name: /Remove passkey/ })
        .isDisabled(),
    ).toBe(true);
    // The first device holds the excluded passkey already: the new one goes on a key.
    await addAuthenticator(page, "usb");
    await page.getByRole("button", { name: "Add a passkey" }).click();
    await until(() => hub.store.passkeys().length === 2);
    await passkeys.nth(1).waitFor();
    const added = passkeys.nth(1);
    await added.getByRole("button", { name: /Remove passkey/ }).click();
    await page.getByRole("button", { name: "Remove passkey", exact: true }).click();
    await until(() => hub.store.passkeys().length === 1);
    await page.getByText("The last passkey cannot be removed: add another one first.").waitFor();
  });

  test("a terminal token is created with a passkey, shown once, and revoking it disconnects the terminal", async () => {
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

  test("a recovery link opened elsewhere registers a new passkey and signs this browser out", async () => {
    const link = `${hub.origin}/#setup=${hub.auth.issueRecoveryToken()}`;
    await page.evaluate(`location.hash = "${new URL(link).hash}"`);
    await page.getByRole("heading", { name: "Recover access" }).waitFor();
    await page.getByRole("link", { name: "Back to pi-lot" }).click();
    await page.getByRole("button", { name: "Sign out" }).waitFor();

    const other = await (await browser.newContext()).newPage();
    await addAuthenticator(other, "internal");
    await other.goto(link);
    await other.getByRole("heading", { name: "Recover access" }).waitFor();
    await other.getByRole("button", { name: "Register a new passkey" }).click();
    await other.getByRole("button", { name: "Sign out" }).waitFor();
    await page.getByRole("heading", { name: "Sign in" }).waitFor();

    await other.evaluate(`location.hash = "workstations"`);
    const lost = other.locator('[aria-labelledby="h-pk"] .row:not(.row-head)', {
      hasNotText: "signed in here",
    });
    await lost.getByRole("button", { name: /Remove passkey/ }).click();
    await other.getByRole("button", { name: "Remove passkey", exact: true }).click();
    await until(() => hub.store.passkeys().length === 1);
    await other.close();
  });
});
