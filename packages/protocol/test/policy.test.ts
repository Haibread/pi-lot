import { describe, expect, test } from "bun:test";
import {
  type CommandRule,
  comparePolicies,
  DEFAULT_POLICY,
  DEFAULT_PROFILE,
  isNormalPath,
  loosens,
  type PolicyProfile,
  profileFor,
  ruleDefinitions,
  strictestPolicy,
  WorkstationPolicy,
} from "../src/index.ts";
import { policyHash } from "../src/policy-hash.ts";

const DOCKER: CommandRule = {
  id: "docker",
  command: "docker",
  description: "run docker",
  sensitive: false,
};

function profile(changes: Partial<PolicyProfile> = {}): PolicyProfile {
  return { ...DEFAULT_PROFILE, ...changes };
}

function only(base: PolicyProfile): WorkstationPolicy {
  return { base, directories: [] };
}

function kinds(previous: WorkstationPolicy, next: WorkstationPolicy) {
  return comparePolicies(previous, next).map(({ kind, directory }) => ({ kind, directory }));
}

describe("comparing policies", () => {
  test("the same policy changes nothing, and neither does a new description", () => {
    expect(comparePolicies(DEFAULT_POLICY, DEFAULT_POLICY)).toEqual([]);
    const before = only(profile({ rules: [DOCKER] }));
    const after = only(profile({ rules: [{ ...DOCKER, description: "docker, any subcommand" }] }));
    expect(comparePolicies(before, after)).toEqual([]);
  });

  test("protecting a branch hardens; unprotecting one loosens", () => {
    const more = only(
      profile({ push: { branches: ["main", "master", "release"], sensitive: true } }),
    );
    expect(comparePolicies(DEFAULT_POLICY, more)).toEqual([
      { kind: "harden", directory: null, text: "A push to `release` asks." },
    ]);
    expect(comparePolicies(more, DEFAULT_POLICY)).toEqual([
      { kind: "loosen", directory: null, text: "A push to `release` no longer asks." },
    ]);
  });

  test("making the push rule sensitive hardens; the reverse loosens", () => {
    const grantable = only(profile({ push: { branches: ["main", "master"], sensitive: false } }));
    expect(kinds(grantable, DEFAULT_POLICY)).toEqual([{ kind: "harden", directory: null }]);
    expect(kinds(DEFAULT_POLICY, grantable)).toEqual([{ kind: "loosen", directory: null }]);
  });

  test("adding a command rule hardens; removing it loosens", () => {
    const docker = only(profile({ rules: [DOCKER] }));
    expect(comparePolicies(DEFAULT_POLICY, docker)).toEqual([
      { kind: "harden", directory: null, text: "`docker` (run docker) asks." },
    ]);
    expect(comparePolicies(docker, DEFAULT_POLICY)).toEqual([
      { kind: "loosen", directory: null, text: "`docker` (run docker) no longer asks." },
    ]);
  });

  test("widening a command hardens; narrowing it loosens", () => {
    const run = only(profile({ rules: [{ ...DOCKER, command: "docker run" }] }));
    const any = only(profile({ rules: [DOCKER] }));
    expect(kinds(run, any)).toEqual([{ kind: "harden", directory: null }]);
    expect(kinds(any, run)).toEqual([{ kind: "loosen", directory: null }]);
  });

  test("making a command rule sensitive hardens; the reverse loosens", () => {
    const grantable = only(profile({ rules: [DOCKER] }));
    const sensitive = only(profile({ rules: [{ ...DOCKER, sensitive: true }] }));
    expect(comparePolicies(grantable, sensitive)).toEqual([
      { kind: "harden", directory: null, text: "`docker` (run docker) asks, once at a time." },
    ]);
    expect(comparePolicies(sensitive, grantable)).toEqual([
      {
        kind: "loosen",
        directory: null,
        text: "`docker` (run docker) can be allowed for a session or always.",
      },
    ]);
  });

  test("a grantable rule moved to another id loosens, since a grant on that id may cover it", () => {
    const renamed = only(profile({ rules: [{ ...DOCKER, id: "containers" }] }));
    expect(loosens(comparePolicies(only(profile({ rules: [DOCKER] })), renamed))).toBe(true);
    const sensitiveRenamed = only(
      profile({ rules: [{ ...DOCKER, id: "containers", sensitive: true }] }),
    );
    expect(loosens(comparePolicies(only(profile({ rules: [DOCKER] })), sensitiveRenamed))).toBe(
      false,
    );
  });

  test("a directory's profile is compared on its own and reported for it", () => {
    const project = { path: "/repo/infra", profile: profile({ rules: [DOCKER] }) };
    const withProject: WorkstationPolicy = { base: DEFAULT_PROFILE, directories: [project] };
    expect(kinds(DEFAULT_POLICY, withProject)).toEqual([
      { kind: "harden", directory: "/repo/infra" },
    ]);
    expect(kinds(withProject, DEFAULT_POLICY)).toEqual([
      { kind: "loosen", directory: "/repo/infra" },
    ]);
  });

  test("a change to the base is reported once, not again for each directory", () => {
    const project = { path: "/repo/infra", profile: profile({ rules: [DOCKER] }) };
    const before: WorkstationPolicy = { base: DEFAULT_PROFILE, directories: [project] };
    const unprotected = { branches: ["main"], sensitive: true };
    const after: WorkstationPolicy = {
      base: profile({ push: unprotected }),
      directories: [{ ...project, profile: profile({ push: unprotected, rules: [DOCKER] }) }],
    };
    expect(comparePolicies(before, after)).toEqual([
      { kind: "loosen", directory: null, text: "A push to `master` no longer asks." },
    ]);
  });
});

describe("the strictest of two policies", () => {
  test("is at least as strict as both, so going to either from it never hardens", () => {
    const a: WorkstationPolicy = {
      base: profile({ push: { branches: ["main"], sensitive: false }, rules: [DOCKER] }),
      directories: [{ path: "/repo", profile: profile({ rules: [] }) }],
    };
    const b: WorkstationPolicy = {
      base: profile({ push: { branches: ["main", "release"], sensitive: true } }),
      directories: [],
    };
    const strictest = strictestPolicy(a, b);
    for (const side of [a, b]) {
      expect(comparePolicies(side, strictest).every((c) => c.kind === "harden")).toBe(true);
      expect(comparePolicies(strictest, side).every((c) => c.kind === "loosen")).toBe(true);
    }
  });
});

describe("profileFor", () => {
  const policy: WorkstationPolicy = {
    base: DEFAULT_PROFILE,
    directories: [
      { path: "/repo", profile: profile({ rules: [DOCKER] }) },
      { path: "/repo/infra/", profile: profile({ rules: [] }) },
    ],
  };

  test("picks the longest directory holding the session's, else the base", () => {
    expect(profileFor(policy, "/repo/web").rules).toEqual([DOCKER]);
    expect(profileFor(policy, "/repo/infra/modules").rules).toEqual([]);
    expect(profileFor(policy, "/repository")).toBe(DEFAULT_PROFILE);
    expect(profileFor(policy, null)).toBe(DEFAULT_PROFILE);
  });
});

describe("hashes and rule definitions", () => {
  test("the hash follows the content, whatever the key order", () => {
    const shuffled = JSON.parse(
      '{"directories":[],"base":{"rules":[],"push":{"sensitive":true,"branches":["main","master"]}}}',
    ) as WorkstationPolicy;
    expect(policyHash(shuffled)).toBe(policyHash(DEFAULT_POLICY));
    expect(policyHash(only(profile({ rules: [DOCKER] })))).not.toBe(policyHash(DEFAULT_POLICY));
  });

  test("a rule's definition changes with its command or sensitivity, not its description", () => {
    const before = ruleDefinitions(only(profile({ rules: [DOCKER] })));
    const described = ruleDefinitions(only(profile({ rules: [{ ...DOCKER, description: "x" }] })));
    const narrowed = ruleDefinitions(
      only(profile({ rules: [{ ...DOCKER, command: "docker run" }] })),
    );
    expect(described.get("docker")).toBe(before.get("docker"));
    expect(narrowed.get("docker")).not.toBe(before.get("docker"));
    expect(narrowed.get("push-protected-branch")).toBe(before.get("push-protected-branch"));
  });
});

describe("directories", () => {
  test("take one written form only, so no two spellings of one directory can differ", () => {
    expect(["/", "/repo", "/repo/infra"].every(isNormalPath)).toBe(true);
    expect(
      ["/repo/", "/repo//infra", "/repo/./infra", "/repo/../etc", "repo"].some(isNormalPath),
    ).toBe(false);
    const parsed = WorkstationPolicy.safeParse({
      base: DEFAULT_PROFILE,
      directories: [{ path: "/r/a/", profile: DEFAULT_PROFILE }],
    });
    expect(parsed.success).toBe(false);
  });
});
