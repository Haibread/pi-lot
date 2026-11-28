import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { useCallback, useEffect, useState } from "react";
import { z } from "zod";

export const AuthState = z.object({ registered: z.boolean(), authenticated: z.boolean() });
export type AuthState = z.infer<typeof AuthState>;

const ErrorBody = z.object({ error: z.string() });

export const PasskeyView = z.object({
  id: z.string().min(1),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
  current: z.boolean(),
});
export type PasskeyView = z.infer<typeof PasskeyView>;

export const TerminalView = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
  connected: z.boolean(),
});
export type TerminalView = z.infer<typeof TerminalView>;
const CreatedTerminal = TerminalView.extend({ token: z.string().min(1) });

const PROMPT_FAILED = "The passkey prompt was closed or failed. Try again.";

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

// The address fragment, and a function to read it again after `history.replaceState`, which
// fires no `hashchange`.
export function useHash(): [string, () => void] {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const onHashChange = () => setHash(location.hash);
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  return [hash, useCallback(() => setHash(location.hash), [])];
}

// A setup link opened while a passkey exists is a recovery link, shown even to a signed-in browser.
export function recovering(state: AuthState, hash: string): boolean {
  return state.registered && setupTokenFromHash(hash) !== null;
}

export async function signOut(): Promise<void> {
  await post("/auth/logout");
}

export async function fetchPasskeys(): Promise<PasskeyView[]> {
  const response = await fetch("/auth/passkeys");
  if (!response.ok) {
    throw new Error(await failure(response));
  }
  return z.array(PasskeyView).parse(await response.json());
}

// Runs the steps of a passkey change: null when it went through, else the error to show.
async function attempt(steps: () => Promise<Response>): Promise<string | null> {
  try {
    const response = await steps();
    return response.ok ? null : await failure(response);
  } catch {
    return PROMPT_FAILED;
  }
}

// The hub accepts a change to its passkeys only from a session that has just used one. A
// confirmation for a proposal names its hash, and serves that proposal only.
async function confirmWithPasskey(proposal?: string): Promise<Response> {
  const purpose = proposal === undefined ? {} : { proposal };
  const options = await post("/auth/confirm/options", purpose);
  if (!options.ok) {
    return options;
  }
  const response = await startAuthentication({ optionsJSON: await options.json() });
  return post("/auth/confirm", { response, ...purpose });
}

// A loosening of a workstation's policy, or a proposal that widens what agents can do, asks for
// the same proof as a change to the passkeys; `send` hands the click to the hub once the passkey
// confirmed.
export function confirmThenSend(send: () => boolean, proposal?: string): Promise<string | null> {
  return attempt(async () => {
    const confirmed = await confirmWithPasskey(proposal);
    if (!confirmed.ok) {
      return confirmed;
    }
    return send()
      ? new Response(null, { status: 204 })
      : Response.json({ error: "The hub is not connected. Try again." }, { status: 503 });
  });
}

export function addPasskey(): Promise<string | null> {
  return attempt(async () => {
    const confirmed = await confirmWithPasskey();
    if (!confirmed.ok) {
      return confirmed;
    }
    const options = await post("/auth/passkeys/options");
    if (!options.ok) {
      return options;
    }
    const response = await startRegistration({ optionsJSON: await options.json() });
    return post("/auth/passkeys", { response });
  });
}

export async function fetchTerminals(): Promise<TerminalView[]> {
  const response = await fetch("/auth/terminals");
  if (!response.ok) {
    throw new Error(await failure(response));
  }
  return z.array(TerminalView).parse(await response.json());
}

// A token outlives the browser session that creates it, so the hub asks for a passkey first.
// The token comes back this once and is never stored by the page.
export async function createTerminal(
  name: string,
): Promise<{ ok: true; name: string; token: string } | { ok: false; error: string }> {
  let response: Response;
  try {
    const confirmed = await confirmWithPasskey();
    response = confirmed.ok ? await post("/auth/terminals", { name }) : confirmed;
  } catch {
    return { ok: false, error: PROMPT_FAILED };
  }
  if (!response.ok) {
    return { ok: false, error: await failure(response) };
  }
  const created = CreatedTerminal.parse(await response.json());
  return { ok: true, name: created.name, token: created.token };
}

export function revokeTerminal(id: string): Promise<string | null> {
  return attempt(() => fetch(`/auth/terminals/${encodeURIComponent(id)}`, { method: "DELETE" }));
}

export function removePasskey(id: string): Promise<string | null> {
  return attempt(async () => {
    const confirmed = await confirmWithPasskey();
    if (!confirmed.ok) {
      return confirmed;
    }
    return fetch(`/auth/passkeys/${encodeURIComponent(id)}`, { method: "DELETE" });
  });
}

export function SignIn({ state, onSignedIn }: { state: AuthState; onSignedIn: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hash] = useHash();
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
      setError(PROMPT_FAILED);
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

  let title = "Sign in";
  let body: React.ReactNode;
  if (state.registered && setupToken) {
    title = "Recover access";
    body = (
      <>
        <p>
          This link registers a new passkey for this hub. It signs out every browser; your other
          passkeys stay registered, so remove the lost one under Machines.
        </p>
        <button
          type="button"
          className="button-primary"
          disabled={busy}
          onClick={() => register(setupToken)}
        >
          Register a new passkey
        </button>
        {state.authenticated ? (
          <p className="sub2">
            This browser is already signed in.{" "}
            <a className="link" href="#overview">
              Back to pi-lot
            </a>
          </p>
        ) : null}
      </>
    );
  } else if (state.registered) {
    body = (
      <>
        <p>Sign in with the passkey you registered for this hub.</p>
        <button type="button" className="button-primary" disabled={busy} onClick={login}>
          Sign in with a passkey
        </button>
        <p className="sub2">
          Lost every passkey? Run <span className="mono">pi-lot-hub recover</span> on the hub's
          machine: it prints a one-time link.
        </p>
      </>
    );
  } else if (setupToken) {
    title = "Set up access";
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
    title = "Set up access";
    body = (
      <p>
        No passkey is registered yet. Open the setup link the hub printed in its log when it
        started.
      </p>
    );
  }

  return (
    <section className="sign-in" aria-labelledby="sign-in-title">
      <h2 id="sign-in-title">{title}</h2>
      {body}
      {error ? (
        <p className="sign-in-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
