import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_POLICY,
  DEFAULT_PROFILE,
  type PolicyProfile,
  type WorkstationPolicy,
} from "@pi-lot/protocol";
import { policyHash } from "@pi-lot/protocol/policy-hash";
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
    const state = new WorkerPolicy();
    const outcome = state.update({ policy: HARDER, version: "abc1234", approval: null });
    expect(outcome.applied).toBe(true);
    expect(state.current).toEqual({ policy: HARDER, version: "abc1234", hash: policyHash(HARDER) });
  });

  test("that loosens without the owner's approval is refused and changes nothing", () => {
    const state = new WorkerPolicy();
    const before = state.current;
    expect(state.update({ policy: LOOSER, version: "abc1234", approval: null })).toEqual({
      applied: false,
      reason: "it loosens the policy without the owner's approval",
      current: before,
    });
    expect(state.current).toBe(before);
  });

  test("that loosens with an approval of another change is refused", () => {
    const state = new WorkerPolicy();
    const otherFrom = { from: policyHash(HARDER), to: policyHash(LOOSER) };
    const otherTo = { from: policyHash(DEFAULT_POLICY), to: policyHash(HARDER) };
    for (const approval of [otherFrom, otherTo]) {
      const outcome = state.update({ policy: LOOSER, version: "abc1234", approval });
      expect(outcome).toMatchObject({
        applied: false,
        reason: "the owner's approval is for another change",
      });
    }
  });

  test("that loosens with the owner's approval of that change applies", () => {
    const state = new WorkerPolicy();
    const approval = { from: state.current.hash, to: policyHash(LOOSER) };
    expect(state.update({ policy: LOOSER, version: "abc1234", approval }).applied).toBe(true);
    expect(state.current.policy).toEqual(LOOSER);
  });

  test("is kept across a restart", () => {
    const store = new WorkerStore(":memory:");
    stores.push(store);
    new WorkerPolicy({ store }).update({ policy: HARDER, version: "abc1234", approval: null });
    expect(new WorkerPolicy({ store }).current.policy).toEqual(HARDER);
  });
});

describe("profileFor", () => {
  test("gives a session the profile of its project's directory", () => {
    const state = new WorkerPolicy({
      initial: policy({}, [
        { path: "/repo/infra", profile: { ...DEFAULT_PROFILE, rules: [DOCKER] } },
      ]),
    });
    expect(state.profileFor("/repo/infra/modules").rules).toEqual([DOCKER]);
    expect(state.profileFor("/repo/web").rules).toEqual([]);
  });
});
