import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_POLICY,
  DEFAULT_PROFILE,
  type PolicyProfile,
  type WorkstationPolicy,
} from "@pi-lot/protocol";
import { applied, policyHash } from "@pi-lot/protocol/policy-hash";
import { WorkerPolicy } from "../src/policy-state.ts";
import { WorkerStore } from "../src/store.ts";

const stores: WorkerStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
});

const DOCKER = { id: "docker", command: "docker", description: "run docker", sensitive: false };

function policy(base: Partial<PolicyProfile>, directories: WorkstationPolicy["directories"] = []) {
  return { base: { ...DEFAULT_PROFILE, ...base }, directories };
}

const HARDER = policy({ rules: [DOCKER] });
const LOOSER = policy({ push: { branches: ["main"], sensitive: true } });

describe("a policy update", () => {
  test("that hardens applies at once, without an approval", () => {
    const state = new WorkerPolicy({ name: "dev-1" });
    const outcome = state.update({ policy: HARDER, version: "abc1234", approval: null });
    expect(outcome.applied).toBe(true);
    expect(state.current).toEqual({ policy: HARDER, version: "abc1234", hash: policyHash(HARDER) });
  });

  test("that loosens without the owner's approval is refused and changes nothing", () => {
    const state = new WorkerPolicy({ name: "dev-1" });
    const before = state.current;
    expect(state.update({ policy: LOOSER, version: "abc1234", approval: null })).toEqual({
      applied: false,
      reason: "it loosens the policy without the owner's approval",
      changes: [{ kind: "loosen", directory: null, text: "A push to `master` no longer asks." }],
      current: before,
    });
    expect(state.current).toBe(before);
  });

  test("that loosens with an approval of another change is refused", () => {
    const state = new WorkerPolicy({ name: "dev-1" });
    const workstation = "dev-1";
    const otherFrom = { workstation, from: policyHash(HARDER), to: policyHash(LOOSER) };
    const otherTo = { workstation, from: policyHash(DEFAULT_POLICY), to: policyHash(HARDER) };
    const otherWorkstation = {
      workstation: "dev-2",
      from: policyHash(DEFAULT_POLICY),
      to: policyHash(LOOSER),
    };
    for (const approval of [otherFrom, otherTo, otherWorkstation]) {
      const outcome = state.update({ policy: LOOSER, version: "abc1234", approval });
      expect(outcome).toMatchObject({
        applied: false,
        reason: "the owner's approval is for another change",
      });
    }
  });

  test("that loosens with the owner's approval of that change applies", () => {
    const state = new WorkerPolicy({ name: "dev-1" });
    const approval = { workstation: "dev-1", from: state.current.hash, to: policyHash(LOOSER) };
    expect(state.update({ policy: LOOSER, version: "abc1234", approval }).applied).toBe(true);
    expect(state.current.policy).toEqual(LOOSER);
  });

  test("is kept across a restart", () => {
    const store = new WorkerStore(":memory:");
    stores.push(store);
    new WorkerPolicy({ name: "dev-1", store }).update({
      policy: HARDER,
      version: "abc1234",
      approval: null,
    });
    expect(new WorkerPolicy({ name: "dev-1", store }).current.policy).toEqual(HARDER);
  });
});

describe("profileFor", () => {
  test("gives a session the profile of its project's directory", () => {
    const state = new WorkerPolicy({
      name: "dev-1",
      initial: policy({}, [
        { path: "/repo/infra", profile: { ...DEFAULT_PROFILE, rules: [DOCKER] } },
      ]),
    });
    expect(state.profileFor("/repo/infra/modules").rules).toEqual([DOCKER]);
    expect(state.profileFor("/repo/web").rules).toEqual([]);
  });
});

describe("directories resolved on the workstation", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A real tree: `work` is a link to `home/u/work`, which holds the project `a`.
  function tree() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-lot-policy-links-")));
    dirs.push(root);
    mkdirSync(join(root, "home", "u", "work", "a", "sub"), { recursive: true });
    symlinkSync(join(root, "home", "u", "work"), join(root, "work"));
    return root;
  }

  const strict = { ...DEFAULT_PROFILE, rules: [DOCKER] };

  test("a directory written through a link resolves to where sessions run", () => {
    const root = tree();
    const state = new WorkerPolicy({
      name: "dev-1",
      initial: policy({}, [{ path: join(root, "work", "a"), profile: strict }]),
    });
    expect(state.profileFor(join(root, "home", "u", "work", "a", "sub")).rules).toEqual([DOCKER]);
  });

  test("a lax entry at the real path of a strict one through a link is compared resolved, and refused", () => {
    const root = tree();
    const linked = join(root, "work", "a");
    const real = join(root, "home", "u", "work", "a");
    const state = new WorkerPolicy({
      name: "dev-1",
      initial: policy({}, [{ path: linked, profile: strict }]),
    });
    const outcome = state.update({
      policy: policy({}, [
        { path: linked, profile: strict },
        { path: `${real}/sub`, profile: DEFAULT_PROFILE },
      ]),
      version: "v2",
      approval: null,
    });
    expect(outcome).toMatchObject({
      applied: false,
      reason: "it loosens the policy without the owner's approval",
    });
    expect(outcome.applied ? [] : outcome.changes.map((c) => c.directory)).toEqual([`${real}/sub`]);
  });

  test("entries that resolve to one directory get the strictest of their profiles, in any order", () => {
    const root = tree();
    const entries = [
      { path: join(root, "work", "a"), profile: strict },
      { path: join(root, "home", "u", "work", "a"), profile: DEFAULT_PROFILE },
    ];
    for (const directories of [entries, [...entries].reverse()]) {
      const state = new WorkerPolicy({ name: "dev-1", initial: policy({}, directories) });
      expect(state.profileFor(join(root, "home", "u", "work", "a")).rules).toEqual([DOCKER]);
    }
  });

  test("a link changed after the policy applied never loosens it", () => {
    const root = tree();
    mkdirSync(join(root, "elsewhere", "a"), { recursive: true });
    const state = new WorkerPolicy({
      name: "dev-1",
      initial: policy({}, [{ path: join(root, "work", "a"), profile: strict }]),
    });
    rmSync(join(root, "work"));
    symlinkSync(join(root, "elsewhere"), join(root, "work"));
    expect(state.profileFor(join(root, "home", "u", "work", "a")).rules).toEqual([DOCKER]);
    expect(state.profileFor(join(root, "elsewhere", "a")).rules).toEqual([DOCKER]);
  });

  test("a session whose directory is unknown gets the strictest of every profile", () => {
    const state = new WorkerPolicy({
      name: "dev-1",
      initial: policy({}, [{ path: "/repo/infra", profile: strict }]),
    });
    expect(state.profileFor(null).rules).toEqual([DOCKER]);
  });
});

describe("the stored policy", () => {
  test("stops the worker when it cannot be read, rather than fall back to the built-in one", () => {
    const store = new WorkerStore(":memory:");
    stores.push(store);
    new WorkerPolicy({ name: "dev-1", store }).update({
      policy: HARDER,
      version: "v1",
      approval: null,
    });
    const tampered = {
      applied: { ...applied(HARDER, "v1"), policy: DEFAULT_POLICY },
      resolved: HARDER,
    };
    store.setPolicy(tampered);
    expect(() => new WorkerPolicy({ name: "dev-1", store })).toThrow(
      "the stored policy cannot be read",
    );
  });
});

describe("a session recorded before its directory was kept", () => {
  test("is judged by the strictest profile when it writes, by its own directory when it reads", () => {
    const store = new WorkerStore(":memory:");
    stores.push(store);
    const row = { label: null, status: "idle" as const, baseCommit: null, dir: null };
    store.addSession({ ...row, sessionId: "w", cwd: "/worktrees/w", readOnly: false });
    store.addSession({ ...row, sessionId: "r", cwd: "/repo/infra", readOnly: true });
    expect(store.sessions().map((s) => [s.sessionId, s.dir])).toEqual([
      ["w", null],
      ["r", "/repo/infra"],
    ]);
  });
});
