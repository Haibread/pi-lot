import { afterEach, describe, expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { helloPayload } from "@pi-lot/protocol/identity";
import { Store } from "../src/store.ts";
import { MAX_PENDING, Workstations } from "../src/workstations.ts";

const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
});

function setup() {
  const store = new Store(":memory:");
  stores.push(store);
  return { store, workstations: new Workstations(store) };
}

function machine(name: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const publicKey = createPublicKey(privateKey).export({ format: "jwk" }).x ?? "";
  const hello = (nonce: string, as = name) => ({
    name: as,
    publicKey,
    signature: sign(null, helloPayload(nonce, as), privateKey).toString("base64url"),
  });
  return { publicKey, hello };
}

describe("Workstations", () => {
  test("a new key waits for approval, then connects under the name it was approved with", () => {
    const { workstations } = setup();
    const laptop = machine("dev-laptop");
    expect(workstations.check(laptop.hello("n1"), "n1")).toMatchObject({ kind: "pending" });
    expect(workstations.check(laptop.hello("n2"), "n2")).toMatchObject({ kind: "pending" });
    expect(workstations.list()).toHaveLength(1);
    expect(workstations.decide(laptop.publicKey, "approve")).toEqual({ ok: true });
    const verdict = workstations.check(laptop.hello("n3", "renamed"), "n3");
    expect(verdict).toMatchObject({
      kind: "accepted",
      workstation: { name: "dev-laptop", role: "dev", status: "approved" },
    });
  });

  test("refuses a hello signed for another nonce", () => {
    const { workstations } = setup();
    const laptop = machine("dev-laptop");
    expect(workstations.check(laptop.hello("old"), "new")).toMatchObject({ kind: "refused" });
    expect(workstations.list()).toEqual([]);
  });

  test("a rejected or revoked key stays out", () => {
    const { workstations } = setup();
    const a = machine("a");
    workstations.check(a.hello("n"), "n");
    expect(workstations.decide(a.publicKey, "reject")).toEqual({ ok: true });
    expect(workstations.check(a.hello("m"), "m")).toEqual({ kind: "revoked" });

    const b = machine("b");
    workstations.check(b.hello("n"), "n");
    workstations.decide(b.publicKey, "approve");
    expect(workstations.decide(b.publicKey, "revoke")).toEqual({ ok: true });
    expect(workstations.check(b.hello("m"), "m")).toEqual({ kind: "revoked" });
  });

  test("refuses to approve a second workstation under an enrolled name", () => {
    const { workstations } = setup();
    const first = machine("dev-laptop");
    const second = machine("dev-laptop");
    workstations.check(first.hello("n"), "n");
    workstations.decide(first.publicKey, "approve");
    workstations.check(second.hello("n"), "n");
    expect(workstations.decide(second.publicKey, "approve")).toMatchObject({ ok: false });
  });

  test("caps the number of pending requests", () => {
    const { workstations } = setup();
    for (let i = 0; i < MAX_PENDING; i++) {
      workstations.check(machine(`m${i}`).hello("n"), "n");
    }
    expect(workstations.check(machine("one-more").hello("n"), "n")).toMatchObject({
      kind: "refused",
    });
  });
});
