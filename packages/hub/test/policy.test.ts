import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_POLICY,
  DEFAULT_PROFILE,
  type HubCommand,
  type WorkstationPolicy,
} from "@pi-lot/protocol";
import { applied, policyHash } from "@pi-lot/protocol/policy-hash";
import { Policies, PolicyFile, resolvePolicy } from "../src/policy.ts";
import { Registry } from "../src/registry.ts";
import { loadPolicy, type Project } from "../src/settings.ts";

const INFRA: Project = {
  name: "infra",
  keywords: [],
  path: "/repo/infra",
  workstations: ["laptop"],
  offline: "fallback",
};

const DOCKER = { id: "docker", command: "docker", description: "run docker", sensitive: false };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function parse(file: unknown) {
  return PolicyFile.parse(file);
}

describe("policy.yaml", () => {
  test("adjusts the built-in profile by base, then workstation, then project", () => {
    const file = parse({
      base: { rules: [{ id: "docker", command: "docker", description: "run docker" }] },
      workstations: { laptop: { push: { branches: ["main", "master", "release"] } } },
      projects: {
        infra: {
          rules: [
            { id: "docker", command: "docker run" },
            { id: "terraform-apply", command: "terraform apply", sensitive: true },
          ],
        },
      },
    });
    const laptop = resolvePolicy(file, [INFRA], "laptop");
    const base = {
      push: { branches: ["main", "master", "release"], sensitive: true },
      rules: [DOCKER],
    };
    expect(laptop).toEqual({
      base,
      directories: [
        {
          path: "/repo/infra",
          profile: {
            push: base.push,
            rules: [
              { id: "docker", command: "docker run", description: "docker run", sensitive: false },
              {
                id: "terraform-apply",
                command: "terraform apply",
                description: "terraform apply",
                sensitive: true,
              },
            ],
          },
        },
      ],
    });
    expect(resolvePolicy(file, [INFRA], "desktop").base.push.branches).toEqual(["main", "master"]);
  });

  test("an empty file gives every workstation the built-in policy", () => {
    expect(resolvePolicy(parse({}), [INFRA], "laptop")).toEqual(DEFAULT_POLICY);
  });

  test.each([
    [{ projects: { web: {} } }, "projects not declared in hub.yaml: web"],
    [{ base: { rules: [DOCKER, DOCKER] } }, "rule ids must be unique"],
    [{ base: { rules: [{ id: "push-protected-branch", command: "git" }] } }, "push rule"],
    [{ base: { push: { branches: ["--force"] } } }, "branches"],
    [{ base: { unknown: true } }, "unknown"],
  ])("refuses %j", (file, error) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-lot-policy-"));
    dirs.push(dir);
    writeFileSync(join(dir, "policy.yaml"), JSON.stringify(file));
    const loaded = loadPolicy(dir, [INFRA]);
    expect(loaded.ok).toBe(false);
    expect(loaded.ok ? "" : loaded.error).toContain(error);
  });

  test("writes each project's directory in one form", () => {
    const file = parse({ projects: { infra: {} } });
    expect(
      resolvePolicy(file, [{ ...INFRA, path: "/repo//infra/./" }], "laptop").directories[0]?.path,
    ).toBe("/repo/infra");
  });

  test("refuses two adjusted projects in one directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-lot-policy-"));
    dirs.push(dir);
    writeFileSync(join(dir, "policy.yaml"), "projects:\n  infra: {}\n  ops: {}\n");
    const loaded = loadPolicy(dir, [INFRA, { ...INFRA, name: "ops", path: "/repo/infra/" }]);
    expect(loaded.ok ? "" : loaded.error).toContain("share the directory /repo/infra");
  });
});

function setup() {
  const registry = new Registry();
  const sent: Array<HubCommand<"policy.update">["body"]> = [];
  const alerts: string[] = [];
  registry.connectWorker(
    { name: "laptop", allowedDirs: ["/repo"], piVersion: "1", sessions: [] },
    (command) => {
      if (command.type === "policy.update") {
        sent.push(command.body);
      }
      return true;
    },
  );
  const policies = new Policies({ registry, alert: (text) => alerts.push(text) });
  return { policies, sent, alerts };
}

const HARDER = parse({ base: { rules: [DOCKER] } });
const LOOSER = parse({ base: { push: { branches: ["main"] } } });

describe("Policies", () => {
  test("pushes a hardening at once, with no approval", () => {
    const { policies, sent } = setup();
    policies.reported("laptop", applied(DEFAULT_POLICY, null));
    policies.configure(HARDER, [], "abc1234");
    expect(sent).toEqual([
      { policy: resolvePolicy(HARDER, [], "laptop"), version: "abc1234", approval: null },
    ]);
    expect(policies.pending()).toEqual([]);
  });

  test("sends nothing to a workstation already on the policy", () => {
    const { policies, sent } = setup();
    policies.configure(HARDER, [], "abc1234");
    policies.reported("laptop", applied(resolvePolicy(HARDER, [], "laptop"), "abc1234"));
    expect(sent).toEqual([]);
  });

  test("holds a loosening for the owner, then sends it with their approval", () => {
    const { policies, sent, alerts } = setup();
    policies.reported("laptop", applied(DEFAULT_POLICY, null));
    policies.configure(LOOSER, [], "abc1234");
    expect(sent).toEqual([]);
    const to = policyHash(resolvePolicy(LOOSER, [], "laptop"));
    expect(policies.pending()).toEqual([
      {
        workstation: "laptop",
        version: "abc1234",
        from: policyHash(DEFAULT_POLICY),
        to,
        loosens: [{ kind: "loosen", directory: null, text: "A push to `master` no longer asks." }],
        hardened: [],
      },
    ]);
    expect(alerts).toEqual([
      "policy.yaml at abc1234 loosens the policy of laptop: it waits for your approval in the web interface.",
    ]);

    const from = policyHash(DEFAULT_POLICY);
    expect(policies.approve("laptop", { workstation: "laptop", from, to: "0".repeat(64) })).toEqual(
      {
        ok: false,
        error: "This policy change is no longer pending.",
      },
    );
    expect(policies.approve("laptop", { workstation: "laptop", from, to })).toEqual({ ok: true });
    expect(sent).toEqual([
      {
        policy: resolvePolicy(LOOSER, [], "laptop"),
        version: "abc1234",
        approval: { workstation: "laptop", from: policyHash(DEFAULT_POLICY), to },
      },
    ]);
    expect(policies.pending()).toEqual([]);
  });

  test("applies the hardening part of a mixed change at once and holds the rest", () => {
    const { policies, sent } = setup();
    policies.reported("laptop", applied(DEFAULT_POLICY, null));
    const mixed = parse({ base: { push: { branches: ["main"] }, rules: [DOCKER] } });
    policies.configure(mixed, [], "abc1234");
    const strictest: WorkstationPolicy = {
      base: { ...DEFAULT_PROFILE, rules: [DOCKER] },
      directories: [],
    };
    expect(sent).toEqual([{ policy: strictest, version: "abc1234", approval: null }]);
    const [pending] = policies.pending();
    expect(pending?.from).toBe(policyHash(strictest));
    expect(pending?.loosens.map((c) => c.text)).toEqual(["A push to `master` no longer asks."]);
    expect(pending?.hardened.map((c) => c.text)).toEqual(["`docker` (run docker) asks."]);

    // The workstation reports what it applied: the same change still waits, with its history.
    policies.reported("laptop", applied(strictest, "abc1234"));
    expect(policies.pending()).toEqual(pending ? [pending] : []);
    expect(sent).toHaveLength(1);
  });

  test("an approval of a change the workstation has since moved past does nothing", () => {
    const { policies } = setup();
    policies.reported("laptop", applied(DEFAULT_POLICY, null));
    policies.configure(LOOSER, [], "abc1234");
    const [pending] = policies.pending();
    policies.reported("laptop", applied(resolvePolicy(HARDER, [], "laptop"), "other"));
    const [again] = policies.pending();
    expect(again?.from).not.toBe(pending?.from);
    expect(
      policies.approve("laptop", {
        workstation: "laptop",
        from: pending?.from ?? "",
        to: pending?.to ?? "",
      }),
    ).toEqual({
      ok: false,
      error: "This policy change is no longer pending.",
    });
  });

  test("a refusal from the workstation is shown to the owner", () => {
    const { policies, alerts } = setup();
    policies.refused("laptop", {
      version: "abc1234",
      to: policyHash(DEFAULT_POLICY),
      reason: "it loosens the policy without the owner's approval",
      changes: [],
      current: applied(DEFAULT_POLICY, null),
    });
    expect(alerts).toEqual([
      "laptop refused the policy at abc1234: it loosens the policy without the owner's approval.",
    ]);
  });

  test("states say what each workstation holds against the file, and its last refusal", () => {
    const { policies } = setup();
    policies.reported("laptop", applied(DEFAULT_POLICY, null));
    expect(policies.states()).toEqual([
      { workstation: "laptop", version: null, upToDate: true, refused: null },
    ]);
    policies.configure(LOOSER, [], "abc1234");
    expect(policies.states()).toEqual([
      { workstation: "laptop", version: null, upToDate: false, refused: null },
    ]);
    policies.refused("laptop", {
      version: "abc1234",
      to: policyHash(resolvePolicy(LOOSER, [], "laptop")),
      reason: "an unknown directory",
      changes: [],
      current: applied(DEFAULT_POLICY, null),
    });
    expect(policies.states()).toEqual([
      { workstation: "laptop", version: null, upToDate: false, refused: "an unknown directory" },
    ]);

    // The owner takes the loosening back out of the file: the refusal is over.
    policies.configure(parse({}), [], "def5678");
    expect(policies.states()).toEqual([
      { workstation: "laptop", version: null, upToDate: true, refused: null },
    ]);
  });

  test("an update the workstation found loosening is not sent again, and waits for the owner", () => {
    const { policies, sent } = setup();
    const project = { ...INFRA, path: "/home/me/work/infra" };
    policies.reported("laptop", applied(DEFAULT_POLICY, null));
    policies.configure(parse({ projects: { infra: {} } }), [project], "abc1234");
    expect(sent).toHaveLength(1);
    const update = sent[0];
    const found = {
      kind: "loosen" as const,
      directory: "/home/me/work/infra",
      text: "`docker` (run docker) no longer asks.",
    };
    policies.refused("laptop", {
      version: "abc1234",
      to: policyHash(update?.policy ?? DEFAULT_POLICY),
      reason: "it loosens the policy without the owner's approval",
      changes: [found],
      current: applied(DEFAULT_POLICY, null),
    });
    expect(sent).toHaveLength(1);
    const [pending] = policies.pending();
    expect(pending?.loosens).toEqual([found]);
    expect(
      policies.approve("laptop", {
        workstation: "laptop",
        from: pending?.from ?? "",
        to: pending?.to ?? "",
      }),
    ).toEqual({ ok: true });
    expect(sent[1]?.approval).toEqual({
      workstation: "laptop",
      from: policyHash(DEFAULT_POLICY),
      to: policyHash(update?.policy ?? DEFAULT_POLICY),
    });
  });
});
