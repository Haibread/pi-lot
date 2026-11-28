import { afterEach, describe, expect, test } from "bun:test";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { Auth, Pending, readCookie, SESSION_COOKIE } from "../src/auth.ts";
import { Store } from "../src/store.ts";
import { SoftPasskey } from "./authenticator.ts";

const ORIGIN = "http://localhost:8484";
const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
});

function setup(now: () => number = Date.now) {
  const store = new Store(":memory:");
  stores.push(store);
  return { store, auth: new Auth({ store, origin: ORIGIN, rpID: "localhost", now }) };
}

async function register(auth: Auth, passkey = new SoftPasskey(ORIGIN)) {
  const token = auth.setupToken ?? "";
  const options = await auth.registrationOptions(token);
  if (!options) {
    throw new Error("no registration options");
  }
  const result = await auth.register(
    token,
    passkey.register(options) as unknown as RegistrationResponseJSON,
  );
  return { passkey, result };
}

const cookie = (token: string) => `${SESSION_COOKIE}=${token}`;

describe("Auth", () => {
  test("registers the first passkey with the setup token, then retires the token", async () => {
    const { auth } = setup();
    const token = auth.setupToken;
    expect(token).not.toBeNull();
    expect(auth.registered()).toBe(false);
    const { result } = await register(auth);
    expect(result.ok).toBe(true);
    expect(auth.registered()).toBe(true);
    expect(auth.setupToken).toBeNull();
    expect(await auth.registrationOptions(token ?? "")).toBeNull();
    if (result.ok) {
      expect(auth.authenticated(cookie(result.token))).toBe(true);
    }
  });

  test("refuses a wrong setup token", async () => {
    const { auth } = setup();
    expect(await auth.registrationOptions("guess")).toBeNull();
  });

  test("signs in with the registered passkey and refuses another one", async () => {
    const { auth } = setup();
    const { passkey } = await register(auth);
    const good = await auth.login(
      passkey.authenticate(await auth.loginOptions()) as unknown as AuthenticationResponseJSON,
    );
    expect(good.ok).toBe(true);

    const stranger = new SoftPasskey(ORIGIN);
    const bad = await auth.login(
      stranger.authenticate(await auth.loginOptions()) as unknown as AuthenticationResponseJSON,
    );
    expect(bad).toEqual({ ok: false, error: "This passkey is not registered with this hub." });
  });

  test("refuses an assertion made for another origin, or replayed", async () => {
    const { auth } = setup();
    const { passkey } = await register(auth);
    const phished = await auth.login(
      passkey.authenticate(await auth.loginOptions(), {
        origin: "https://evil.example",
      }) as unknown as AuthenticationResponseJSON,
    );
    expect(phished.ok).toBe(false);

    const assertion = passkey.authenticate(await auth.loginOptions());
    expect((await auth.login(assertion as unknown as AuthenticationResponseJSON)).ok).toBe(true);
    const replay = await auth.login(assertion as unknown as AuthenticationResponseJSON);
    expect(replay).toEqual({ ok: false, error: "The sign-in expired; start again." });
  });

  test("a challenge expires after five minutes", async () => {
    let now = Date.now();
    const { auth } = setup(() => now);
    const { passkey } = await register(auth);
    const options = await auth.loginOptions();
    now += 5 * 60 * 1000 + 1;
    const late = await auth.login(
      passkey.authenticate(options) as unknown as AuthenticationResponseJSON,
    );
    expect(late.ok).toBe(false);
  });

  test("signing out ends the session", async () => {
    const { auth } = setup();
    const { result } = await register(auth);
    if (!result.ok) {
      throw new Error("registration failed");
    }
    auth.logout(cookie(result.token));
    expect(auth.authenticated(cookie(result.token))).toBe(false);
    expect(auth.authenticated(null)).toBe(false);
    expect(auth.authenticated(cookie("forged"))).toBe(false);
  });

  test("a hub that restarts on the same store keeps the passkey and needs no setup", async () => {
    const { store, auth } = setup();
    await register(auth);
    const restarted = new Auth({ store, origin: ORIGIN, rpID: "localhost" });
    expect(restarted.setupToken).toBeNull();
    expect(restarted.registered()).toBe(true);
  });
});

const assertion = (value: unknown) => value as unknown as AuthenticationResponseJSON;
const attestation = (value: unknown) => value as unknown as RegistrationResponseJSON;

// Registers the first passkey and returns it with the cookie of its session.
async function owner(auth: Auth) {
  const { passkey, result } = await register(auth);
  if (!result.ok) {
    throw new Error("registration failed");
  }
  return { passkey, session: cookie(result.token) };
}

async function confirmWith(auth: Auth, session: string, passkey: SoftPasskey) {
  const options = await auth.confirmationOptions(session);
  if (!options) {
    throw new Error("no confirmation options");
  }
  return auth.confirm(session, assertion(passkey.authenticate(options)));
}

async function addSecond(auth: Auth, session: string) {
  const options = await auth.additionOptions(session);
  if (!("challenge" in options)) {
    throw new Error(options.ok ? "no options" : options.error);
  }
  const second = new SoftPasskey(ORIGIN);
  return { second, result: await auth.addPasskey(session, attestation(second.register(options))) };
}

describe("managing passkeys", () => {
  test("a confirmed session adds a second passkey, which then signs in", async () => {
    const { auth } = setup();
    const { passkey, session } = await owner(auth);
    expect(await confirmWith(auth, session, passkey)).toEqual({ ok: true });
    const options = await auth.additionOptions(session);
    expect("challenge" in options && options.excludeCredentials?.map((c) => c.id)).toEqual([
      passkey.id,
    ]);
    const { second, result } = await addSecond(auth, session);
    expect(result).toEqual({ ok: true });
    const login = await auth.login(assertion(second.authenticate(await auth.loginOptions())));
    expect(login.ok).toBe(true);
    if (login.ok) {
      expect(auth.passkeys(cookie(login.token))?.map((p) => [p.id, p.current])).toEqual([
        [passkey.id, false],
        [second.id, true],
      ]);
    }
  });

  test("lists the passkeys with when they were added and last used", async () => {
    const added = Date.now();
    let now = added;
    const { auth } = setup(() => now);
    const { passkey, session } = await owner(auth);
    expect(auth.passkeys(session)).toEqual([
      { id: passkey.id, createdAt: added, lastUsedAt: null, current: true },
    ]);
    now += 60_000;
    await confirmWith(auth, session, passkey);
    expect(auth.passkeys(session)?.[0]?.lastUsedAt).toBe(added + 60_000);
    expect(auth.passkeys(null)).toBeNull();
  });

  test("adding or removing needs a passkey confirmation of the last five minutes", async () => {
    let now = Date.now();
    const { auth } = setup(() => now);
    const { passkey, session } = await owner(auth);
    expect(await auth.additionOptions(session)).toMatchObject({ ok: false, reason: "unconfirmed" });
    expect(auth.removePasskey(session, passkey.id)).toMatchObject({ reason: "unconfirmed" });
    expect(await auth.additionOptions(null)).toMatchObject({ reason: "signed-out" });
    expect(await auth.confirmationOptions(null)).toBeNull();

    await confirmWith(auth, session, passkey);
    const options = await auth.additionOptions(session);
    now += 5 * 60 * 1000 + 1;
    const late = await auth.addPasskey(
      session,
      attestation(new SoftPasskey(ORIGIN).register(options as { challenge: string })),
    );
    expect(late).toMatchObject({ ok: false, reason: "unconfirmed" });
    expect(auth.passkeys(session)).toHaveLength(1);
  });

  test("a confirmation needs a registered passkey and holds for its own session only", async () => {
    const { auth } = setup();
    const { passkey, session } = await owner(auth);
    const stranger = await confirmWith(auth, session, new SoftPasskey(ORIGIN));
    expect(stranger).toMatchObject({ ok: false, reason: "invalid" });
    const other = await auth.login(assertion(passkey.authenticate(await auth.loginOptions())));
    await confirmWith(auth, session, passkey);
    if (other.ok) {
      expect(await auth.additionOptions(cookie(other.token))).toMatchObject({
        reason: "unconfirmed",
      });
    }
  });

  test("removing a passkey signs out the browsers it signed in, and never the last one", async () => {
    const { auth } = setup();
    const ended: number[] = [];
    auth.onSessionsEnded(() => ended.push(1));
    const { passkey, session } = await owner(auth);
    await confirmWith(auth, session, passkey);
    expect(auth.removePasskey(session, passkey.id)).toMatchObject({ ok: false, reason: "last" });
    expect(auth.removePasskey(session, "nope")).toMatchObject({ ok: false, reason: "unknown" });
    const { second } = await addSecond(auth, session);
    const login = await auth.login(assertion(second.authenticate(await auth.loginOptions())));
    if (!login.ok) {
      throw new Error("login failed");
    }
    expect(auth.removePasskey(session, second.id)).toEqual({ ok: true });
    expect(auth.authenticated(cookie(login.token))).toBe(false);
    expect(auth.authenticated(session)).toBe(true);
    expect(ended).toHaveLength(1);
    const refused = await auth.login(assertion(second.authenticate(await auth.loginOptions())));
    expect(refused.ok).toBe(false);
  });
});

describe("challenges", () => {
  test("another session asking for challenges again and again does not void a confirmation", async () => {
    const { auth } = setup();
    const { passkey, session } = await owner(auth);
    const stolen = await auth.login(assertion(passkey.authenticate(await auth.loginOptions())));
    if (!stolen.ok) {
      throw new Error("login failed");
    }
    const options = await auth.confirmationOptions(session);
    for (let i = 0; i < 3; i++) {
      await auth.confirmationOptions(cookie(stolen.token));
      await auth.loginOptions();
    }
    const confirmed = await auth.confirm(
      session,
      assertion(passkey.authenticate(options as { challenge: string })),
    );
    expect(confirmed).toEqual({ ok: true });
  });

  test("two sign-in prompts open at once both work, each once", async () => {
    const { auth } = setup();
    const { passkey } = await owner(auth);
    const first = await auth.loginOptions();
    const second = await auth.loginOptions();
    const answer = assertion(passkey.authenticate(first));
    expect((await auth.login(answer)).ok).toBe(true);
    expect((await auth.login(assertion(passkey.authenticate(second)))).ok).toBe(true);
    expect(await auth.login(answer)).toEqual({
      ok: false,
      error: "The sign-in expired; start again.",
    });
  });
});

describe("pending challenges", () => {
  test("keep at most their limit, dropping the oldest", () => {
    const pending = new Pending(Date.now, 3);
    for (let i = 0; i < 5000; i++) {
      pending.remember(`slot-${i}`, `c${i}`);
    }
    expect(pending.size).toBe(3);
    expect(pending.take("slot-4996")).toBeNull();
    expect(pending.take("slot-4997")).toBe("c4997");
  });

  test("drop the expired ones as new ones arrive, and a slot asked again starts over", () => {
    let now = 0;
    const pending = new Pending(() => now);
    pending.remember("a", "1");
    pending.remember("b", "2");
    now += 4 * 60 * 1000;
    pending.remember("a", "3");
    now += 60 * 1000 + 1;
    pending.remember("c", "4");
    expect(pending.size).toBe(2);
    expect(pending.take("b")).toBeNull();
    expect(pending.take("a")).toBe("3");
  });

  test("thousands of sign-in requests leave a recent sign-in working", async () => {
    const { auth } = setup();
    const { passkey } = await owner(auth);
    const flooded = await auth.loginOptions();
    for (let i = 0; i < 2000; i++) {
      await auth.loginOptions();
    }
    const recent = await auth.loginOptions();
    expect((await auth.login(assertion(passkey.authenticate(recent)))).ok).toBe(true);
    expect((await auth.login(assertion(passkey.authenticate(flooded)))).ok).toBe(false);
  });
});

describe("recovery", () => {
  test("a recovery token adds a passkey, signs out every browser and keeps the others", async () => {
    const { auth } = setup();
    const ended: number[] = [];
    auth.onSessionsEnded(() => ended.push(1));
    const { passkey, session } = await owner(auth);
    expect(auth.setupToken).toBeNull();
    const token = auth.issueRecoveryToken();
    expect(auth.setupToken).toBe(token);
    const { passkey: fresh, result } = await register(auth);
    expect(result.ok).toBe(true);
    expect(auth.authenticated(session)).toBe(false);
    expect(ended).toHaveLength(1);
    expect(auth.setupToken).toBeNull();
    expect(await auth.registrationOptions(token)).toBeNull();
    if (result.ok) {
      expect(auth.passkeys(cookie(result.token))?.map((p) => [p.id, p.current])).toEqual([
        [passkey.id, false],
        [fresh.id, true],
      ]);
    }
  });

  test("a recovery token lasts fifteen minutes, and a newer one replaces it", async () => {
    let now = Date.now();
    const { auth } = setup(() => now);
    await owner(auth);
    const first = auth.issueRecoveryToken();
    const second = auth.issueRecoveryToken();
    expect(await auth.registrationOptions(first)).toBeNull();
    expect(await auth.registrationOptions(second)).not.toBeNull();
    now += 15 * 60 * 1000 + 1;
    expect(auth.setupToken).toBeNull();
    expect(await auth.registrationOptions(second)).toBeNull();
  });

  test("a passkey already registered is refused through a setup link", async () => {
    const { auth, store } = setup();
    const { passkey } = await owner(auth);
    const token = auth.issueRecoveryToken();
    const options = await auth.registrationOptions(token);
    const again = await auth.register(
      token,
      attestation(passkey.register(options as { challenge: string })),
    );
    expect(again).toEqual({ ok: false, error: "This passkey is already registered." });
    expect(store.passkeys()).toHaveLength(1);
  });

  test("a recovery token issued while a registration is checked stays valid", async () => {
    const { auth } = setup();
    await owner(auth);
    const token = auth.issueRecoveryToken();
    const options = await auth.registrationOptions(token);
    const registering = auth.register(
      token,
      attestation(new SoftPasskey(ORIGIN).register(options as { challenge: string })),
    );
    const newer = auth.issueRecoveryToken();
    expect((await registering).ok).toBe(true);
    expect(auth.setupToken).toBe(newer);
  });

  test("a recovery token replaces the first setup link too", async () => {
    const { auth } = setup();
    const printed = auth.setupToken ?? "";
    const token = auth.issueRecoveryToken();
    expect(await auth.registrationOptions(printed)).toBeNull();
    expect(await auth.registrationOptions(token)).not.toBeNull();
  });
});

describe("readCookie", () => {
  test("reads one cookie among several", () => {
    expect(readCookie("a=1; pi_lot_session=abc=; b=2", "pi_lot_session")).toBe("abc=");
    expect(readCookie(null, "pi_lot_session")).toBeNull();
  });
});
