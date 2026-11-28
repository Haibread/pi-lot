import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { log } from "./log.ts";
import type { Store } from "./store.ts";

export const SESSION_COOKIE = "pi_lot_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export interface AuthOptions {
  store: Store;
  origin: string;
  rpID: string;
  now?: () => number;
}

interface Challenge {
  value: string;
  expiresAt: number;
}

export type AuthResult = { ok: true; token: string } | { ok: false; error: string };

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
}

// One owner, one or more passkeys. The first passkey is registered with a one-time setup
// token the hub prints at start; every later sign-in is a passkey assertion.
export class Auth {
  readonly #store: Store;
  readonly #origin: string;
  readonly #rpID: string;
  readonly #now: () => number;
  #setupToken: string | null;
  #registration: Challenge | null = null;
  #login: Challenge | null = null;

  constructor(options: AuthOptions) {
    this.#store = options.store;
    this.#origin = options.origin;
    this.#rpID = options.rpID;
    this.#now = options.now ?? Date.now;
    this.#setupToken = this.registered() ? null : randomBytes(24).toString("base64url");
  }

  get setupToken(): string | null {
    return this.#setupToken;
  }

  get secureCookie(): boolean {
    return this.#origin.startsWith("https:");
  }

  registered(): boolean {
    return this.#store.passkeys().length > 0;
  }

  async registrationOptions(
    setupToken: string,
  ): Promise<PublicKeyCredentialCreationOptionsJSON | null> {
    if (this.#setupToken === null || !sameSecret(setupToken, this.#setupToken)) {
      return null;
    }
    const options = await generateRegistrationOptions({
      rpName: "pi-lot",
      rpID: this.#rpID,
      userName: "owner",
      attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    this.#registration = { value: options.challenge, expiresAt: this.#now() + CHALLENGE_TTL_MS };
    return options;
  }

  async register(setupToken: string, response: RegistrationResponseJSON): Promise<AuthResult> {
    const challenge = this.#take("registration");
    if (this.#setupToken === null || !sameSecret(setupToken, this.#setupToken)) {
      return { ok: false, error: "The setup link is no longer valid." };
    }
    if (!challenge) {
      return { ok: false, error: "The registration expired; start again." };
    }
    let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: this.#origin,
        expectedRPID: this.#rpID,
        requireUserVerification: true,
      });
    } catch (error) {
      log.warning("auth.register.rejected", { error });
      return { ok: false, error: "The passkey could not be verified." };
    }
    if (!verification.verified) {
      return { ok: false, error: "The passkey could not be verified." };
    }
    const { credential } = verification.registrationInfo;
    this.#store.addPasskey({
      id: credential.id,
      publicKey: credential.publicKey,
      counter: credential.counter,
      transports: credential.transports ?? [],
    });
    this.#setupToken = null;
    log.info("auth.passkey.registered", { credential: credential.id.slice(0, 8) });
    return { ok: true, token: this.#openSession() };
  }

  async loginOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const options = await generateAuthenticationOptions({
      rpID: this.#rpID,
      userVerification: "required",
      allowCredentials: this.#store.passkeys().map((passkey) => ({
        id: passkey.id,
        transports: passkey.transports as AuthenticatorTransport[],
      })),
    });
    this.#login = { value: options.challenge, expiresAt: this.#now() + CHALLENGE_TTL_MS };
    return options;
  }

  async login(response: AuthenticationResponseJSON): Promise<AuthResult> {
    const challenge = this.#take("login");
    if (!challenge) {
      return { ok: false, error: "The sign-in expired; start again." };
    }
    const passkey = this.#store.passkeys().find((candidate) => candidate.id === response.id);
    if (!passkey) {
      return { ok: false, error: "This passkey is not registered with this hub." };
    }
    let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: this.#origin,
        expectedRPID: this.#rpID,
        credential: {
          id: passkey.id,
          publicKey: passkey.publicKey,
          counter: passkey.counter,
          transports: passkey.transports as AuthenticatorTransport[],
        },
        requireUserVerification: true,
      });
    } catch (error) {
      log.warning("auth.login.rejected", { error });
      return { ok: false, error: "The passkey could not be verified." };
    }
    if (!verification.verified) {
      return { ok: false, error: "The passkey could not be verified." };
    }
    this.#store.updateCounter(passkey.id, verification.authenticationInfo.newCounter);
    log.info("auth.login", { credential: passkey.id.slice(0, 8) });
    return { ok: true, token: this.#openSession() };
  }

  authenticated(cookieHeader: string | null): boolean {
    const token = readCookie(cookieHeader, SESSION_COOKIE);
    return token !== null && this.#store.webSessionValid(hash(token));
  }

  logout(cookieHeader: string | null): void {
    const token = readCookie(cookieHeader, SESSION_COOKIE);
    if (token !== null) {
      this.#store.removeWebSession(hash(token));
    }
  }

  sessionCookie(token: string): string {
    const maxAge = Math.floor(SESSION_TTL_MS / 1000);
    const secure = this.secureCookie ? "; Secure" : "";
    return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
  }

  clearedCookie(): string {
    const secure = this.secureCookie ? "; Secure" : "";
    return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`;
  }

  #openSession(): string {
    const token = randomBytes(32).toString("base64url");
    this.#store.addWebSession(hash(token), this.#now() + SESSION_TTL_MS);
    return token;
  }

  // A challenge is used once, whatever the outcome, and only within its lifetime.
  #take(kind: "registration" | "login"): string | null {
    const challenge = kind === "registration" ? this.#registration : this.#login;
    if (kind === "registration") {
      this.#registration = null;
    } else {
      this.#login = null;
    }
    return challenge && challenge.expiresAt > this.#now() ? challenge.value : null;
  }
}

export function readCookie(header: string | null, name: string): string | null {
  for (const part of header?.split(";") ?? []) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) {
      return value.join("=");
    }
  }
  return null;
}
