import { afterEach, describe, expect, test } from "bun:test";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { Auth, readCookie, SESSION_COOKIE } from "../src/auth.ts";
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

describe("readCookie", () => {
  test("reads one cookie among several", () => {
    expect(readCookie("a=1; pi_lot_session=abc=; b=2", "pi_lot_session")).toBe("abc=");
    expect(readCookie(null, "pi_lot_session")).toBeNull();
  });
});
