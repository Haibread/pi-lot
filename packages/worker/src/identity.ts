import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  sign,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { helloPayload, shortCode } from "@pi-lot/protocol/identity";
import { log } from "./log.ts";

export interface Identity {
  publicKey: string;
  code: string;
  signHello: (nonce: string, name: string) => string;
}

function rawPublicKey(privateKey: KeyObject): string {
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  if (typeof jwk.x !== "string") {
    throw new Error("not an Ed25519 key");
  }
  return jwk.x;
}

// The workstation's Ed25519 key, created on first start. The hub only ever sees its public
// half; losing the file means enrolling the workstation again.
export function loadIdentity(stateDir: string): Identity {
  const path = join(stateDir, "identity.pem");
  let privateKey: KeyObject;
  if (existsSync(path)) {
    const mode = statSync(path).mode & 0o777;
    if (mode & 0o077) {
      throw new Error(`${path} is readable by others (mode ${mode.toString(8)}); run chmod 600`);
    }
    privateKey = createPrivateKey(readFileSync(path));
  } else {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    ({ privateKey } = generateKeyPairSync("ed25519"));
    writeFileSync(path, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
    chmodSync(path, 0o600);
    log.info("identity.created", { path });
  }
  const publicKey = rawPublicKey(privateKey);
  return {
    publicKey,
    code: shortCode(publicKey),
    signHello: (nonce, name) =>
      sign(null, helloPayload(nonce, name), privateKey).toString("base64url"),
  };
}
