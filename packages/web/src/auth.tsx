import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { useEffect, useState } from "react";
import { z } from "zod";

export const AuthState = z.object({ registered: z.boolean(), authenticated: z.boolean() });
export type AuthState = z.infer<typeof AuthState>;

const ErrorBody = z.object({ error: z.string() });

export async function fetchAuthState(): Promise<AuthState> {
  return AuthState.parse(await (await fetch("/auth/state")).json());
}

async function post(path: string, body: unknown = {}): Promise<Response> {
  return fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function failure(response: Response): Promise<string> {
  const parsed = ErrorBody.safeParse(await response.json().catch(() => null));
  return parsed.success ? parsed.data.error : `The hub answered ${response.status}.`;
}

export function setupTokenFromHash(hash: string): string | null {
  const match = /^#setup=([A-Za-z0-9_-]+)$/.exec(hash);
  return match?.[1] ?? null;
}

export async function signOut(): Promise<void> {
  await post("/auth/logout");
}

export function SignIn({ state, onSignedIn }: { state: AuthState; onSignedIn: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const onHashChange = () => setHash(location.hash);
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  const setupToken = setupTokenFromHash(hash);

  const run = async (steps: () => Promise<Response>) => {
    setBusy(true);
    setError(null);
    try {
      const response = await steps();
      if (response.ok) {
        history.replaceState(null, "", location.pathname);
        onSignedIn();
      } else {
        setError(await failure(response));
      }
    } catch {
      setError("The passkey prompt was closed or failed. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const register = (token: string) =>
    run(async () => {
      const options = await post("/auth/register/options", { setupToken: token });
      if (!options.ok) {
        return options;
      }
      const response = await startRegistration({ optionsJSON: await options.json() });
      return post("/auth/register", { setupToken: token, response });
    });

  const login = () =>
    run(async () => {
      const options = await post("/auth/login/options");
      const response = await startAuthentication({ optionsJSON: await options.json() });
      return post("/auth/login", { response });
    });

  let body: React.ReactNode;
  if (state.registered) {
    body = (
      <>
        <p>Sign in with the passkey you registered for this hub.</p>
        <button type="button" className="button-primary" disabled={busy} onClick={login}>
          Sign in with a passkey
        </button>
      </>
    );
  } else if (setupToken) {
    body = (
      <>
        <p>No passkey is registered yet. Register one now; it will be the only way in.</p>
        <button
          type="button"
          className="button-primary"
          disabled={busy}
          onClick={() => register(setupToken)}
        >
          Register a passkey
        </button>
      </>
    );
  } else {
    body = (
      <p>
        No passkey is registered yet. Open the setup link the hub printed in its log when it
        started.
      </p>
    );
  }

  return (
    <section className="sign-in" aria-labelledby="sign-in-title">
      <h2 id="sign-in-title">{state.registered ? "Sign in" : "Set up access"}</h2>
      {body}
      {error ? (
        <p className="sign-in-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
