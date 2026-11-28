import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { Proposal } from "@pi-lot/protocol";
import type { Conversation, Output } from "../src/channel.ts";
import { WEB_CAPABILITIES } from "../src/channels/web.ts";
import { Hub } from "../src/hub.ts";
import { MAX_PENDING_PROPOSALS, Proposals } from "../src/proposals.ts";
import { Router } from "../src/routing.ts";
import { Store } from "../src/store.ts";
import { WaitingRequests } from "../src/waiting.ts";
import { fakeWorker, Registry, scriptedAgent, sequentialIds } from "./support.ts";

const HUB_YAML = `# The owner's hub.
timezone: Europe/Paris # where the day starts
budget: # what sessions may spend
  daily: 3 # euros a day

projects:
  # The main one.
  - name: app
    path: /srv/repos/app
    workstations: [dev-1]
`;

const AGE_KEY = `age1${"q".repeat(58)}`;

function files(hubYaml = HUB_YAML) {
  const dir = mkdtempSync(join(tmpdir(), "pi-lot-proposals-"));
  const configFile = join(dir, "hub.yaml");
  writeFileSync(configFile, hubYaml);
  return { dir, configFile };
}

function proposals(configFile: string, dir: string) {
  const registry = new Registry({ newId: sequentialIds() });
  const waiting = new WaitingRequests({ newId: () => "w-1" });
  const store = new Store(":memory:");
  const p = new Proposals({ configFile, memoryDir: dir, registry, waiting, journal: store });
  return { p, registry, waiting, store };
}

function ok(result: { ok: true; value: Proposal } | { ok: false; error: string }): Proposal {
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.value;
}

function client(id = "c1"): Conversation & { received: Output[] } {
  const received: Output[] = [];
  return {
    id,
    channel: "web",
    capabilities: WEB_CAPABILITIES,
    received,
    send: (output) => received.push(output),
  };
}

async function hubSetup(hubYaml = HUB_YAML) {
  const { dir, configFile } = files(hubYaml);
  const registry = new Registry({ newId: sequentialIds() });
  const waiting = new WaitingRequests({ newId: () => "w-1" });
  const router = new Router(registry, [], undefined, waiting);
  const store = new Store(":memory:");
  const p = new Proposals({ configFile, memoryDir: dir, registry, waiting, journal: store });
  const scripted = await scriptedAgent(registry, router, dir, store, undefined, p);
  const hub = new Hub({
    router,
    agent: scripted.agent,
    memory: scripted.memory,
    configFile,
    history: store,
    proposals: p,
    publicUrl: "https://hub.example",
  });
  hub.receive(client("setup"), { channel: "web", user: "owner", text: "/reload", attachments: [] });
  await hub.idle();
  return { ...scripted, hub, registry, waiting, store, configFile, dir, proposals: p };
}

const errors = (c: { received: Output[] }) =>
  c.received.flatMap((o) => (o.type === "error" ? [o.text] : []));
const notices = (c: { received: Output[] }) =>
  c.received.flatMap((o) => (o.type === "notice" ? [o.text] : []));

describe("proposals", () => {
  test("a hub.yaml change shows its diff, and its write keeps the comments and the layout", () => {
    const { dir, configFile } = files();
    const { p } = proposals(configFile, dir);
    const proposal = ok(p.propose({ kind: "config", section: "budget", value: { daily: 5 } }));
    expect(proposal).toMatchObject({ class: "click", file: "hub.yaml", widens: [], undoes: null });
    expect(proposal.diff).toContain("-  daily: 3 # euros a day\n+  daily: 5 # euros a day");
    expect(readFileSync(configFile, "utf8")).toBe(HUB_YAML);

    const checked = p.check({ id: proposal.id, hash: proposal.hash });
    if (!checked.ok) {
      throw new Error(checked.error);
    }
    p.write(checked.value);
    expect(readFileSync(configFile, "utf8")).toBe(HUB_YAML.replace("daily: 3", "daily: 5"));
  });

  test("a project is added, changed and removed by name, the other comments kept", () => {
    const { dir, configFile } = files();
    const { p } = proposals(configFile, dir);
    const apply = (input: unknown) => {
      const proposal = ok(p.propose(input));
      const checked = p.check({ id: proposal.id, hash: proposal.hash });
      if (!checked.ok) {
        throw new Error(checked.error);
      }
      p.write(checked.value);
      return proposal;
    };
    apply({
      kind: "project",
      name: "docs",
      value: { path: "/srv/repos/docs", workstations: ["dev-1"] },
    });
    apply({
      kind: "project",
      name: "app",
      value: { path: "/srv/repos/app", workstations: ["dev-1", "dev-2"] },
    });
    const text = readFileSync(configFile, "utf8");
    expect(text).toContain("# The main one.");
    expect(text).toContain("timezone: Europe/Paris # where the day starts");
    expect(Bun.YAML.parse(text)).toMatchObject({
      projects: [
        { name: "app", workstations: ["dev-1", "dev-2"] },
        { name: "docs", path: "/srv/repos/docs" },
      ],
    });
    const removed = apply({ kind: "project", name: "docs", value: null });
    expect(removed.summary).toBe("Remove the project docs from hub.yaml.");
    expect(readFileSync(configFile, "utf8")).not.toContain("docs");
    expect(p.propose({ kind: "project", name: "nope", value: null })).toEqual({
      ok: false,
      error: "hub.yaml declares no project nope",
    });
  });

  test("a change is refused when it is not one the hub knows, or yields an invalid file", () => {
    const { dir, configFile } = files();
    const { p } = proposals(configFile, dir);
    expect(p.propose({ kind: "shell", command: "rm -rf /" }).ok).toBe(false);
    const invalid = p.propose({ kind: "config", section: "budget", value: { daily: -1 } });
    expect(invalid.ok).toBe(false);
    expect(invalid.ok ? "" : invalid.error).toContain("the result is not a valid hub.yaml");
    expect(p.propose({ kind: "config", section: "budget", value: { daily: 3 } })).toEqual({
      ok: false,
      error: "this changes nothing in hub.yaml",
    });
    expect(p.list()).toEqual([]);
  });

  test("a click applies only with the hash shown, and never once the file moved", () => {
    const { dir, configFile } = files();
    const { p } = proposals(configFile, dir);
    const proposal = ok(p.propose({ kind: "config", section: "budget", value: { daily: 5 } }));
    expect(p.check({ id: proposal.id, hash: "0".repeat(64) })).toEqual({
      ok: false,
      error: `Proposal ${proposal.id} does not match what was shown.`,
    });
    writeFileSync(configFile, `${HUB_YAML}# edited by hand\n`);
    expect(p.check({ id: proposal.id, hash: proposal.hash })).toEqual({
      ok: false,
      error: `hub.yaml changed since proposal ${proposal.id}: ask the hub to propose it again.`,
    });
    expect(p.list()).toEqual([]);
    expect(readFileSync(configFile, "utf8")).toBe(`${HUB_YAML}# edited by hand\n`);
  });

  test("what widens what agents can do is of class passkey, and refused while that is off", () => {
    const { dir, configFile } = files();
    const { p } = proposals(configFile, dir);
    const backup = {
      kind: "config",
      section: "backup",
      value: { directory: "/b", recipient: AGE_KEY },
    };
    const refused = p.propose(backup);
    expect(refused.ok).toBe(false);
    expect(refused.ok ? "" : refused.error).toContain("widens what agents can do");
    expect(p.propose({ kind: "workstation.accept", code: "abcd-efgh" }).ok).toBe(false);
    writeFileSync(
      join(dir, "policy.yaml"),
      "base:\n  push:\n    branches: [main, master, release]\n",
    );
    expect(
      p.propose({
        kind: "policy",
        scope: { kind: "base" },
        value: { push: { branches: ["main"] } },
      }).ok,
    ).toBe(false);
    expect(p.list()).toEqual([]);

    p.passkeyProposals = true;
    const proposal = ok(p.propose(backup));
    expect(proposal.class).toBe("passkey");
    expect(proposal.widens).toEqual([
      "the backups are encrypted for another age key, whose holder can read them",
    ]);
  });

  test("a stricter policy is a click, and names the policy each workstation is to hold", () => {
    const { dir, configFile } = files();
    const { p, registry } = proposals(configFile, dir);
    fakeWorker(registry);
    writeFileSync(join(dir, "policy.yaml"), "# Mine.\nbase:\n  push:\n    branches: [main]\n");
    const proposal = ok(
      p.propose({
        kind: "policy",
        scope: { kind: "base" },
        value: { push: { branches: ["main", "release"] } },
      }),
    );
    expect(proposal).toMatchObject({ class: "click", file: "policy.yaml" });
    expect(proposal.policies).toEqual([{ workstation: "dev-1", to: expect.any(String) }]);
    expect(proposal.diff).toContain("-    branches: [main]\n+    branches: [main, release]");
  });

  test("newer proposals push the oldest out", () => {
    const { dir, configFile } = files();
    const { p } = proposals(configFile, dir);
    const outcomes: string[] = [];
    p.onChange((event) => event.type === "resolved" && outcomes.push(event.outcome));
    for (let daily = 4; daily < 5 + MAX_PENDING_PROPOSALS; daily++) {
      ok(p.propose({ kind: "config", section: "budget", value: { daily } }));
    }
    expect(p.list()).toHaveLength(MAX_PENDING_PROPOSALS);
    expect(outcomes).toEqual(["superseded"]);
  });
});

describe("proposals in the hub", () => {
  test("the agent proposes, nothing changes, then the owner's click writes, reloads and logs it", async () => {
    const { hub, script, configFile, store, prompts } = await hubSetup();
    let proposal: Proposal | undefined;
    hub.proposals.onChange((event) => {
      if (event.type === "proposed") {
        proposal = event.proposal;
      }
    });
    script([
      fauxAssistantMessage(
        fauxToolCall("propose_change", {
          change: { kind: "config", section: "budget", value: { daily: 8 } },
        }),
      ),
      fauxAssistantMessage("Proposed."),
      fauxAssistantMessage("Done."),
    ]);
    const c = client();
    hub.connect(c);
    hub.receive(c, {
      channel: "web",
      user: "owner",
      text: "raise the budget to 8",
      attachments: [],
    });
    await hub.idle();
    if (!proposal) {
      throw new Error("no proposal");
    }
    expect(c.received.findLast((o) => o.type === "proposals")).toEqual({
      type: "proposals",
      proposals: [proposal],
    });
    expect(readFileSync(configFile, "utf8")).toBe(HUB_YAML);
    expect(hub.budget.status().daily).toBe(3);

    hub.applyProposal(c, { id: proposal.id, hash: proposal.hash });
    await hub.idle();
    expect(readFileSync(configFile, "utf8")).toBe(HUB_YAML.replace("daily: 3", "daily: 8"));
    expect(hub.budget.status().daily).toBe(8);
    expect(notices(c)).toContain(
      `Applied proposal ${proposal.id} as change #1: Set budget in hub.yaml.`,
    );
    expect(c.received).toContainEqual({
      type: "proposal.resolved",
      id: proposal.id,
      outcome: "applied",
    });
    expect(store.lastChange()).toMatchObject({
      id: 1,
      channel: "web",
      proposal: proposal.id,
      diff: proposal.diff,
      inverse: { kind: "config", section: "budget", value: { daily: 3 } },
    });

    // A second click on the same hash finds nothing to apply.
    hub.applyProposal(c, { id: proposal.id, hash: proposal.hash });
    await hub.idle();
    expect(errors(c).at(-1)).toBe(`Proposal ${proposal.id} is no longer pending.`);

    hub.receive(c, { channel: "web", user: "owner", text: "thanks", attachments: [] });
    await hub.idle();
    expect(prompts.at(-1)).toContain(`The user applied proposal ${proposal.id}`);
  });

  test("a click on another hash, or on a file edited since, applies nothing", async () => {
    const { hub, configFile } = await hubSetup();
    const c = client();
    hub.connect(c);
    const proposal = ok(
      hub.proposals.propose({ kind: "config", section: "budget", value: { daily: 8 } }),
    );
    hub.applyProposal(c, { id: proposal.id, hash: "f".repeat(64) });
    await hub.idle();
    expect(errors(c)).toEqual([`Proposal ${proposal.id} does not match what was shown.`]);

    writeFileSync(configFile, HUB_YAML.replace("daily: 3", "daily: 4"));
    hub.applyProposal(c, { id: proposal.id, hash: proposal.hash });
    await hub.idle();
    expect(errors(c).at(-1)).toContain("hub.yaml changed since proposal");
    expect(readFileSync(configFile, "utf8")).toContain("daily: 4");
    expect(hub.budget.status().daily).toBe(3);
  });

  test("a passkey proposal never applies by a click, only with a confirmation", async () => {
    const { hub, configFile } = await hubSetup();
    hub.proposals.passkeyProposals = true;
    const c = client();
    hub.connect(c);
    const proposal = ok(
      hub.proposals.propose({
        kind: "config",
        section: "backup",
        value: { directory: "/b", recipient: AGE_KEY },
      }),
    );
    hub.applyProposal(c, { id: proposal.id, hash: proposal.hash });
    hub.applyProposal(c, { id: proposal.id, hash: proposal.hash }, () => false);
    await hub.idle();
    expect(errors(c)).toEqual([
      `Confirm with your passkey on the web: https://hub.example/#proposal/${proposal.id}`,
      `Confirm with your passkey on the web: https://hub.example/#proposal/${proposal.id}`,
    ]);
    expect(readFileSync(configFile, "utf8")).toBe(HUB_YAML);
    expect(hub.proposals.list()).toEqual([proposal]);
  });

  test("a waiting request cancelled by a proposal comes back with the undo, also on a click", async () => {
    const { hub, waiting, script } = await hubSetup();
    const c = client();
    hub.connect(c);
    const added = waiting.add({
      workstations: ["dev-2"],
      project: null,
      cwd: "/srv/repos/app",
      prompt: "tidy up",
      label: "tidy",
      readOnly: false,
      conversation: null,
    });
    if (!added.ok) {
      throw new Error(added.error);
    }
    const cancel = ok(hub.proposals.propose({ kind: "waiting.cancel", id: "w-1" }));
    hub.applyProposal(c, { id: cancel.id, hash: cancel.hash });
    await hub.idle();
    expect(waiting.list()).toEqual([]);

    let undo: Proposal | undefined;
    hub.proposals.onChange((event) => {
      if (event.type === "proposed") {
        undo = event.proposal;
      }
    });
    script([
      fauxAssistantMessage(fauxToolCall("propose_undo", {})),
      fauxAssistantMessage("Proposed the undo."),
    ]);
    hub.receive(c, {
      channel: "web",
      user: "owner",
      text: "undo the last change",
      attachments: [],
    });
    await hub.idle();
    if (!undo) {
      throw new Error("no undo");
    }
    expect(undo).toMatchObject({ undoes: 1, change: { kind: "waiting.restore" } });
    expect(waiting.list()).toEqual([]);
    hub.applyProposal(c, { id: undo.id, hash: undo.hash });
    await hub.idle();
    expect(waiting.list()).toEqual([added.value]);
  });

  test("a grant is revoked through a proposal; that change has no undo", async () => {
    const { hub, registry } = await hubSetup();
    const sent = fakeWorker(registry);
    const record = registry.workers.get("dev-1");
    if (!record) {
      throw new Error("no worker");
    }
    record.grants = [
      {
        rule: { id: "docker", description: "docker commands" },
        sessionId: null,
        grantedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const c = client();
    hub.connect(c);
    const revoke = ok(
      hub.proposals.propose({
        kind: "grant.revoke",
        workstation: "dev-1",
        ruleId: "docker",
        sessionId: null,
      }),
    );
    expect(sent).toEqual([]);
    hub.applyProposal(c, { id: revoke.id, hash: revoke.hash });
    await hub.idle();
    expect(sent).toContainEqual({
      type: "approval.revoke",
      body: { ruleId: "docker", sessionId: null },
    });
    expect(hub.proposals.undo()).toEqual({
      ok: false,
      error: "change #1 (Revoke the always grant for docker commands on dev-1.) cannot be undone",
    });
  });
});
