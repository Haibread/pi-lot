import { describe, expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { helloPayload, shortCode, verifyHello } from "../src/identity.ts";

function keyPair() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const publicKey = createPublicKey(privateKey).export({ format: "jwk" }).x ?? "";
  const signHello = (nonce: string, name: string) =>
    sign(null, helloPayload(nonce, name), privateKey).toString("base64url");
  return { publicKey, signHello };
}

describe("verifyHello", () => {
  test("accepts a signature of this nonce and name by this key only", () => {
    const { publicKey, signHello } = keyPair();
    const signature = signHello("nonce-1", "dev-laptop");
    expect(verifyHello({ publicKey, signature, nonce: "nonce-1", name: "dev-laptop" })).toBe(true);
    expect(verifyHello({ publicKey, signature, nonce: "nonce-2", name: "dev-laptop" })).toBe(false);
    expect(verifyHello({ publicKey, signature, nonce: "nonce-1", name: "dev-tower" })).toBe(false);
    expect(
      verifyHello({
        publicKey: keyPair().publicKey,
        signature,
        nonce: "nonce-1",
        name: "dev-laptop",
      }),
    ).toBe(false);
  });

  test("refuses a malformed key or signature without throwing", () => {
    expect(verifyHello({ publicKey: "short", signature: "x", nonce: "n", name: "a" })).toBe(false);
  });
});

describe("shortCode", () => {
  test("is eight Crockford characters, stable for a key", () => {
    const { publicKey } = keyPair();
    const code = shortCode(publicKey);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(shortCode(publicKey)).toBe(code);
    expect(shortCode(keyPair().publicKey)).not.toBe(code);
  });
});
