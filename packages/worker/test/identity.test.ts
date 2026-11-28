import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyHello } from "@pi-lot/protocol/identity";
import { loadIdentity } from "../src/identity.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-lot-identity-"));
  dirs.push(dir);
  return join(dir, "state");
}

describe("loadIdentity", () => {
  test("creates a private key readable by the owner only, then loads the same one", () => {
    const dir = stateDir();
    const first = loadIdentity(dir);
    expect(statSync(join(dir, "identity.pem")).mode & 0o777).toBe(0o600);
    const again = loadIdentity(dir);
    expect(again.publicKey).toBe(first.publicKey);
    expect(again.code).toBe(first.code);
  });

  test("signs hellos the hub can verify", () => {
    const identity = loadIdentity(stateDir());
    const signature = identity.signHello("nonce", "dev-laptop");
    expect(
      verifyHello({ publicKey: identity.publicKey, signature, nonce: "nonce", name: "dev-laptop" }),
    ).toBe(true);
  });

  test("refuses a key file others can read", () => {
    const dir = stateDir();
    loadIdentity(dir);
    chmodSync(join(dir, "identity.pem"), 0o644);
    expect(() => loadIdentity(dir)).toThrow("is readable by others");
  });
});
