import { createHash, createPublicKey, verify } from "node:crypto";

// What a worker signs to answer the hub's challenge: bound to this protocol, the nonce the
// hub just sent on this connection, and the name the worker announces.
export function helloPayload(nonce: string, name: string): Buffer {
  return Buffer.from(`pi-lot worker hello v1\n${nonce}\n${name}`, "utf8");
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function publicKeyFromRaw(raw: string) {
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.length !== 32) {
    throw new Error("an Ed25519 public key is 32 bytes");
  }
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]),
    format: "der",
    type: "spki",
  });
}

export function verifyHello(options: {
  publicKey: string;
  signature: string;
  nonce: string;
  name: string;
}): boolean {
  try {
    return verify(
      null,
      helloPayload(options.nonce, options.name),
      publicKeyFromRaw(options.publicKey),
      Buffer.from(options.signature, "base64url"),
    );
  } catch {
    return false;
  }
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

// Eight Crockford base32 characters (40 bits) of the key's SHA-256, shown on the worker and in
// the web interface so the user can tell their machine's request from someone else's.
export function shortCode(publicKey: string): string {
  const digest = createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest();
  let bits = 0n;
  for (const byte of digest.subarray(0, 5)) {
    bits = (bits << 8n) | BigInt(byte);
  }
  let code = "";
  for (let i = 7; i >= 0; i--) {
    code += CROCKFORD[Number((bits >> BigInt(i * 5)) & 31n)];
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}
