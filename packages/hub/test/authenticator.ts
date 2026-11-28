// A software passkey for tests: produces the same attestation and assertion structures a
// platform authenticator does, so the hub's real verification code runs against them.
import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

function sha256(data: Uint8Array | string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function uint32(value: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

export class SoftPasskey {
  readonly credentialId = new Uint8Array(crypto.getRandomValues(new Uint8Array(16)));
  readonly #privateKey: KeyObject;
  readonly #publicJwk: { x: string; y: string };
  #counter = 0;

  constructor(readonly origin: string) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.#privateKey = privateKey;
    const jwk = publicKey.export({ format: "jwk" });
    this.#publicJwk = { x: jwk.x ?? "", y: jwk.y ?? "" };
  }

  get id(): string {
    return isoBase64URL.fromBuffer(this.credentialId);
  }

  get rpID(): string {
    return new URL(this.origin).hostname;
  }

  #clientData(type: string, challenge: string): Uint8Array<ArrayBuffer> {
    return new TextEncoder().encode(
      JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }),
    );
  }

  register(options: { challenge: string }) {
    const cose = new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, isoBase64URL.toBuffer(this.#publicJwk.x)],
      [-3, isoBase64URL.toBuffer(this.#publicJwk.y)],
    ]);
    const idLength = new Uint8Array([0, this.credentialId.length]);
    const authData = concat(
      sha256(this.rpID),
      new Uint8Array([FLAG_UP | FLAG_UV | FLAG_AT]),
      uint32(this.#counter),
      new Uint8Array(16),
      idLength,
      this.credentialId,
      isoCBOR.encode(cose),
    );
    type CBOR = Parameters<typeof isoCBOR.encode>[0];
    const attestationObject = isoCBOR.encode(
      new Map<string, CBOR>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", authData],
      ]),
    );
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key" as const,
      response: {
        clientDataJSON: isoBase64URL.fromBuffer(
          this.#clientData("webauthn.create", options.challenge),
        ),
        attestationObject: isoBase64URL.fromBuffer(attestationObject),
        transports: ["internal"],
      },
      clientExtensionResults: {},
    };
  }

  authenticate(options: { challenge: string }, overrides: { origin?: string } = {}) {
    this.#counter += 1;
    const authData = concat(
      sha256(this.rpID),
      new Uint8Array([FLAG_UP | FLAG_UV]),
      uint32(this.#counter),
    );
    const clientData = overrides.origin
      ? new TextEncoder().encode(
          JSON.stringify({
            type: "webauthn.get",
            challenge: options.challenge,
            origin: overrides.origin,
            crossOrigin: false,
          }),
        )
      : this.#clientData("webauthn.get", options.challenge);
    const signature = sign("sha256", concat(authData, sha256(clientData)), this.#privateKey);
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key" as const,
      response: {
        clientDataJSON: isoBase64URL.fromBuffer(clientData),
        authenticatorData: isoBase64URL.fromBuffer(authData),
        signature: isoBase64URL.fromBuffer(new Uint8Array(signature)),
      },
      clientExtensionResults: {},
    };
  }
}
