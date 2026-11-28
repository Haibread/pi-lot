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
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { log } from "./log.ts";
import type { Store, StoredPasskey } from "./store.ts";

export const SESSION_COOKIE = "pi_lot_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const CONFIRMATION_TTL_MS = 5 * 60 * 1000;
const FRESH_CONFIRMATION_MS = 60 * 1000;
export const RECOVERY_TTL_MS = 15 * 60 * 1000;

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

export type Refusal = "signed-out" | "unconfirmed" | "invalid" | "last" | "unknown";
export type ChangeResult = { ok: true } | { ok: false; reason: Refusal; error: string };

export interface PasskeyView {
  id: string;
  createdAt: number;
  lastUsedAt: number | null;
  // Whether it opened the session asking.
  current: boolean;
}

const SIGNED_OUT: ChangeResult = { ok: false, reason: "signed-out", error: "Sign in first." };
const UNCONFIRMED: ChangeResult = {
  ok: false,
  reason: "unconfirmed",
  error: "Confirm with a passkey first.",
};

// Anyone who reaches the hub can ask for a sign-in challenge: past this many, the oldest goes.
const MAX_SIGN_IN_PROMPTS = 32;

const SETUP_SLOT = "setup";
// A confirmation is made for one purpose: a proposal's hash, or null for the passkey changes,
// terminal tokens and policy approvals that ask for one.
const confirmSlot = (session: string, purpose: string | null) =>
  `confirm:${session}:${purpose ?? ""}`;
const addSlot = (session: string) => `add:${session}`;

// The challenge an assertion answers, read from its client data before verifying it, to find
// which sign-in prompt it belongs to.
function challengeOf(response: AuthenticationResponseJSON): string {
  try {
    const data: unknown = JSON.parse(isoBase64URL.toUTF8String(response.response.clientDataJSON));
    return typeof data === "object" && data !== null && "challenge" in data
      ? String(data.challenge)
      : "";
  } catch {
    return "";
  }
}

// Challenges waiting for their answer, by slot; each is used once and only within its lifetime.
// They all live as long, so insertion order is expiry order and pruning stops at the first one
// still alive.
export class Pending {
  readonly #challenges = new Map<string, Challenge>();
  readonly #now: () => number;
  readonly #limit: number;

  constructor(now: () => number, limit = Number.POSITIVE_INFINITY) {
    this.#now = now;
    this.#limit = limit;
  }

  get size(): number {
    return this.#challenges.size;
  }

  remember(slot: string, value: string): void {
    const now = this.#now();
    for (const [key, challenge] of this.#challenges) {
      if (challenge.expiresAt > now) {
        break;
      }
      this.#challenges.delete(key);
    }
    this.#challenges.delete(slot);
    this.#challenges.set(slot, { value, expiresAt: now + CHALLENGE_TTL_MS });
    if (this.#challenges.size > this.#limit) {
      const [oldest] = this.#challenges.keys();
      this.#challenges.delete(oldest ?? "");
    }
  }

  take(slot: string): string | null {
    const challenge = this.#challenges.get(slot);
    this.#challenges.delete(slot);
    return challenge && challenge.expiresAt > this.#now() ? challenge.value : null;
  }
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
}

// One owner, one or more passkeys. The first passkey is registered with a one-time setup
// token the hub prints at start, and a lost one is replaced with a recovery token asked for on
// the hub's own machine; every other change to the passkeys needs a session that has just
// confirmed with a passkey.
export class Auth {
  readonly #store: Store;
  readonly #origin: string;
  readonly #rpID: string;
  readonly #now: () => number;
  #setup: { value: string; expiresAt: number | null } | null;
  // One challenge for the setup link and one per session to confirm or to add a passkey; sign-in
  // prompts, keyed by their challenge, apart. Asking for a challenge never voids someone else's.
  readonly #challenges: Pending;
  readonly #signIns: Pending;
  // Session hash → until when its passkey confirmation holds, and what it was made for.
  readonly #confirmed = new Map<string, { until: number; purpose: string | null }>();
  readonly #sessionsEnded = new Set<() => void>();

  constructor(options: AuthOptions) {
    this.#store = options.store;
    this.#origin = options.origin;
    this.#rpID = options.rpID;
    this.#now = options.now ?? Date.now;
    this.#challenges = new Pending(this.#now);
    this.#signIns = new Pending(this.#now, MAX_SIGN_IN_PROMPTS);
    this.#setup = this.registered()
      ? null
      : { value: randomBytes(24).toString("base64url"), expiresAt: null };
  }

  get setupToken(): string | null {
    const setup = this.#setup;
    return setup && (setup.expiresAt === null || setup.expiresAt > this.#now())
      ? setup.value
      : null;
  }

  get secureCookie(): boolean {
    return this.#origin.startsWith("https:");
  }

  registered(): boolean {
    return this.#store.passkeys().length > 0;
  }

  // Called after sessions end, so open connections of those sessions can be closed.
  onSessionsEnded(listener: () => void): void {
    this.#sessionsEnded.add(listener);
  }

  // A setup token that registers one more passkey within fifteen minutes and signs out every
  // browser; it replaces any earlier one. Only the hub's local socket asks for it.
  issueRecoveryToken(): string {
    const value = randomBytes(24).toString("base64url");
    this.#setup = { value, expiresAt: this.#now() + RECOVERY_TTL_MS };
    log.warning("auth.recovery.issued", { minutes: RECOVERY_TTL_MS / 60_000 });
    return value;
  }

  async registrationOptions(
    setupToken: string,
  ): Promise<PublicKeyCredentialCreationOptionsJSON | null> {
    return this.#setupValid(setupToken) ? this.#creationOptions(SETUP_SLOT) : null;
  }

  async register(setupToken: string, response: RegistrationResponseJSON): Promise<AuthResult> {
    const challenge = this.#challenges.take(SETUP_SLOT);
    if (!this.#setupValid(setupToken)) {
      return { ok: false, error: "The setup link is no longer valid." };
    }
    const setup = this.#setup;
    if (!challenge) {
      return { ok: false, error: "The registration expired; start again." };
    }
    const verified = await this.#verifyCreation(challenge, response);
    if (typeof verified === "string") {
      return { ok: false, error: verified };
    }
    if (this.#known(verified.id)) {
      return { ok: false, error: "This passkey is already registered." };
    }
    const recovering = this.registered();
    this.#store.addPasskey(verified, this.#now());
    // A recovery token issued while this one was being verified stays valid.
    if (this.#setup === setup) {
      this.#setup = null;
    }
    if (recovering) {
      this.#store.removeWebSessions();
      // A recovery assumes a lost device: the terminal tokens go with the browser sessions.
      this.#store.removeTerminals();
      this.#confirmed.clear();
      log.warning("auth.recovered", { credential: verified.id.slice(0, 8) });
      this.#ended();
    } else {
      log.info("auth.passkey.registered", { credential: verified.id.slice(0, 8) });
    }
    return { ok: true, token: this.#openSession(verified.id) };
  }

  loginOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
    return this.#requestOptions(this.#signIns, (challenge) => challenge);
  }

  async login(response: AuthenticationResponseJSON): Promise<AuthResult> {
    const verified = await this.#verifyAssertion(this.#signIns, challengeOf(response), response);
    if (!verified.ok) {
      return verified;
    }
    log.info("auth.login", { credential: verified.id.slice(0, 8) });
    return { ok: true, token: this.#openSession(verified.id) };
  }

  authenticated(cookieHeader: string | null): boolean {
    return this.#session(cookieHeader) !== null;
  }

  // The hashed token of a valid session, to recognise its connections later.
  sessionId(cookieHeader: string | null): string | null {
    return this.#session(cookieHeader)?.hash ?? null;
  }

  // Spends the session's passkey confirmation, when it is under a minute old and was made for
  // this purpose: an action that asks for it, a policy loosening or a proposal, needs an
  // assertion of its own, never one left over or made for another proposal.
  takeConfirmation(sessionId: string, purpose: string | null = null): boolean {
    const confirmed = this.#confirmed.get(sessionId);
    this.#confirmed.delete(sessionId);
    if (confirmed === undefined || confirmed.purpose !== purpose) {
      return false;
    }
    return this.#now() < confirmed.until - CONFIRMATION_TTL_MS + FRESH_CONFIRMATION_MS;
  }

  sessionValid(sessionId: string): boolean {
    return this.#store.webSession(sessionId) !== undefined;
  }

  logout(cookieHeader: string | null): void {
    const token = readCookie(cookieHeader, SESSION_COOKIE);
    if (token !== null) {
      this.#store.removeWebSession(hash(token));
      this.#confirmed.delete(hash(token));
      this.#ended();
    }
  }

  passkeys(cookieHeader: string | null): PasskeyView[] | null {
    const session = this.#session(cookieHeader);
    if (!session) {
      return null;
    }
    return this.#store.passkeys().map((passkey) => ({
      id: passkey.id,
      createdAt: passkey.createdAt,
      lastUsedAt: passkey.lastUsedAt,
      current: passkey.id === session.passkeyId,
    }));
  }

  // A purpose is carried in the challenge the authenticator signs, after its random part.
  async confirmationOptions(
    cookieHeader: string | null,
    purpose: string | null = null,
  ): Promise<PublicKeyCredentialRequestOptionsJSON | null> {
    const session = this.#session(cookieHeader);
    if (!session) {
      return null;
    }
    const challenge =
      purpose === null
        ? undefined
        : new Uint8Array(Buffer.concat([randomBytes(32), Buffer.from(purpose, "utf8")]));
    return this.#requestOptions(
      this.#challenges,
      () => confirmSlot(session.hash, purpose),
      challenge,
    );
  }

  async confirm(
    cookieHeader: string | null,
    response: AuthenticationResponseJSON,
    purpose: string | null = null,
  ): Promise<ChangeResult> {
    const session = this.#session(cookieHeader);
    if (!session) {
      return SIGNED_OUT;
    }
    const verified = await this.#verifyAssertion(
      this.#challenges,
      confirmSlot(session.hash, purpose),
      response,
    );
    if (!verified.ok) {
      return { ok: false, reason: "invalid", error: verified.error };
    }
    for (const [id, confirmed] of this.#confirmed) {
      if (confirmed.until <= this.#now()) {
        this.#confirmed.delete(id);
      }
    }
    this.#confirmed.set(session.hash, { until: this.#now() + CONFIRMATION_TTL_MS, purpose });
    return { ok: true };
  }

  async additionOptions(
    cookieHeader: string | null,
  ): Promise<PublicKeyCredentialCreationOptionsJSON | ChangeResult> {
    const refused = this.#unconfirmed(cookieHeader);
    const session = this.#session(cookieHeader);
    return refused ?? (session ? this.#creationOptions(addSlot(session.hash)) : SIGNED_OUT);
  }

  async addPasskey(
    cookieHeader: string | null,
    response: RegistrationResponseJSON,
  ): Promise<ChangeResult> {
    const refused = this.#unconfirmed(cookieHeader);
    const session = this.#session(cookieHeader);
    if (refused || !session) {
      return refused ?? SIGNED_OUT;
    }
    const challenge = this.#challenges.take(addSlot(session.hash));
    if (!challenge) {
      return { ok: false, reason: "invalid", error: "The registration expired; start again." };
    }
    const verified = await this.#verifyCreation(challenge, response);
    if (typeof verified === "string") {
      return { ok: false, reason: "invalid", error: verified };
    }
    if (this.#known(verified.id)) {
      return { ok: false, reason: "invalid", error: "This passkey is already registered." };
    }
    this.#store.addPasskey(verified, this.#now());
    log.info("auth.passkey.added", { credential: verified.id.slice(0, 8) });
    return { ok: true };
  }

  removePasskey(cookieHeader: string | null, id: string): ChangeResult {
    return this.#unconfirmed(cookieHeader) ?? this.removeConfirmedPasskey(id);
  }

  // For a change whose fresh confirmation the caller already spent (`takeConfirmation`).
  removeConfirmedPasskey(id: string): ChangeResult {
    const outcome = this.#store.removePasskey(id);
    if (outcome === "last") {
      return { ok: false, reason: "last", error: "The last passkey cannot be removed." };
    }
    if (outcome === "unknown") {
      return {
        ok: false,
        reason: "unknown",
        error: "This passkey is not registered with this hub.",
      };
    }
    log.info("auth.passkey.removed", { credential: id.slice(0, 8) });
    this.#ended();
    return { ok: true };
  }

  // The passkey that opened a valid session, which a terminal token it creates is bound to.
  sessionPasskey(cookieHeader: string | null): string | null {
    return this.#session(cookieHeader)?.passkeyId ?? null;
  }

  passkeyOfSession(sessionId: string): string | null {
    return this.#store.webSession(sessionId)?.passkeyId ?? null;
  }

  passkeyList(): { id: string; createdAt: number }[] {
    return this.#store.passkeys().map(({ id, createdAt }) => ({ id, createdAt }));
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

  #session(cookieHeader: string | null): { hash: string; passkeyId: string } | null {
    const token = readCookie(cookieHeader, SESSION_COOKIE);
    if (token === null) {
      return null;
    }
    const session = this.#store.webSession(hash(token));
    return session ? { hash: hash(token), passkeyId: session.passkeyId } : null;
  }

  #unconfirmed(cookieHeader: string | null): ChangeResult | null {
    const session = this.#session(cookieHeader);
    if (!session) {
      return SIGNED_OUT;
    }
    const confirmed = this.#confirmed.get(session.hash);
    return confirmed !== undefined && confirmed.purpose === null && confirmed.until > this.#now()
      ? null
      : UNCONFIRMED;
  }

  #setupValid(token: string): boolean {
    const current = this.setupToken;
    return current !== null && sameSecret(token, current);
  }

  #ended(): void {
    for (const listener of this.#sessionsEnded) {
      listener();
    }
  }

  #openSession(passkeyId: string): string {
    const token = randomBytes(32).toString("base64url");
    this.#store.addWebSession(hash(token), this.#now() + SESSION_TTL_MS, passkeyId);
    return token;
  }

  #known(id: string): boolean {
    return this.#store.passkeys().some((passkey) => passkey.id === id);
  }

  async #creationOptions(slot: string): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const options = await generateRegistrationOptions({
      rpName: "pi-lot",
      rpID: this.#rpID,
      userName: "owner",
      attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      excludeCredentials: this.#store.passkeys().map((passkey) => ({
        id: passkey.id,
        transports: passkey.transports as AuthenticatorTransport[],
      })),
    });
    this.#challenges.remember(slot, options.challenge);
    return options;
  }

  async #verifyCreation(
    challenge: string,
    response: RegistrationResponseJSON,
  ): Promise<StoredPasskey | string> {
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
      return "The passkey could not be verified.";
    }
    if (!verification.verified) {
      return "The passkey could not be verified.";
    }
    const { credential } = verification.registrationInfo;
    return {
      id: credential.id,
      publicKey: credential.publicKey,
      counter: credential.counter,
      transports: credential.transports ?? [],
    };
  }

  async #requestOptions(
    pending: Pending,
    slotOf: (challenge: string) => string,
    challenge?: Uint8Array<ArrayBuffer>,
  ): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const options = await generateAuthenticationOptions({
      rpID: this.#rpID,
      ...(challenge ? { challenge } : {}),
      userVerification: "required",
      allowCredentials: this.#store.passkeys().map((passkey) => ({
        id: passkey.id,
        transports: passkey.transports as AuthenticatorTransport[],
      })),
    });
    pending.remember(slotOf(options.challenge), options.challenge);
    return options;
  }

  async #verifyAssertion(
    pending: Pending,
    slot: string,
    response: AuthenticationResponseJSON,
  ): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
    const challenge = pending.take(slot);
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
    this.#store.passkeyUsed(passkey.id, verification.authenticationInfo.newCounter, this.#now());
    return { ok: true, id: passkey.id };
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
