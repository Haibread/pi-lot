import { Fragment, useCallback, useEffect, useState } from "react";
import { addPasskey, fetchPasskeys, type PasskeyView, removePasskey } from "./auth.tsx";
import type { StatusView } from "./model.ts";
import { SectionHead, StatusGlyph } from "./ui.tsx";

const REGISTERED: StatusView = { glyph: "on", word: "Registered", tone: null, pulse: false };

const pad = (n: number) => String(n).padStart(2, "0");

// "today 09:14" on the day itself, else the local date, so a glance tells recent from stale.
export function passkeyTime(ms: number | null, now: Date = new Date()): string {
  if (ms === null) {
    return "never";
  }
  const at = new Date(ms);
  const date = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  return at.toDateString() === now.toDateString()
    ? `today ${pad(at.getHours())}:${pad(at.getMinutes())}`
    : date;
}

// The first characters of a credential id, as the hub's log names it.
export const shortId = (id: string): string => id.slice(0, 8);

function RemoveConfirm({
  passkey,
  busy,
  onCancel,
  onRemove,
}: {
  passkey: PasskeyView;
  busy: boolean;
  onCancel: () => void;
  onRemove: () => void;
}) {
  return (
    <div className="confirm-row">
      <p>
        Remove passkey <span className="mono">{shortId(passkey.id)}</span>? It can no longer sign
        in, and every browser it signed in is signed out
        {passkey.current ? ", this one included" : ""}.
      </p>
      <button type="button" className="btn btn-secondary" disabled={busy} onClick={onCancel}>
        Keep
      </button>
      <button type="button" className="btn btn-danger" disabled={busy} onClick={onRemove}>
        Remove passkey
      </button>
    </div>
  );
}

export function PasskeysSection() {
  const [passkeys, setPasskeys] = useState<PasskeyView[]>([]);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<"add" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    () =>
      fetchPasskeys()
        .then(setPasskeys)
        .catch(() => setError("The passkeys could not be loaded.")),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const change = async (kind: "add" | "remove", run: () => Promise<string | null>) => {
    setBusy(kind);
    setError(null);
    const failed = await run();
    setBusy(null);
    setError(failed);
    if (!failed) {
      setConfirming(null);
      await load();
    }
  };

  const last = passkeys.length === 1;
  return (
    <section className="sec" aria-labelledby="h-pk">
      <SectionHead
        id="h-pk"
        title="Passkeys"
        count={passkeys.length}
        end={
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy !== null}
            onClick={() => change("add", addPasskey)}
          >
            {busy === "add" ? "Waiting for the passkey…" : "Add a passkey"}
          </button>
        }
      />
      <div className="rows tpk">
        <div className="row row-head" aria-hidden="true">
          <span />
          <span>Passkey</span>
          <span className="c-ad">Added</span>
          <span className="c-us">Last used</span>
          <span className="c-ac" />
        </div>
        {passkeys.map((passkey) => (
          <Fragment key={passkey.id}>
            <div className="row">
              <StatusGlyph status={REGISTERED} className="c-g" />
              <span className="cell c-nm">
                <span className="mono">{shortId(passkey.id)}</span>
                {passkey.current ? <span className="here"> · signed in here</span> : null}
              </span>
              <span className="cell c-ad">{passkeyTime(passkey.createdAt)}</span>
              <span className="cell c-us">{passkeyTime(passkey.lastUsedAt)}</span>
              <span className="cell c-ac">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={last || busy !== null}
                  title={last ? "The last passkey cannot be removed" : undefined}
                  aria-label={`Remove passkey ${shortId(passkey.id)}…`}
                  aria-expanded={confirming === passkey.id}
                  onClick={() => setConfirming(confirming === passkey.id ? null : passkey.id)}
                >
                  Remove…
                </button>
              </span>
              <span className="cell c-mt sub2">
                Added {passkeyTime(passkey.createdAt)} · last used {passkeyTime(passkey.lastUsedAt)}
              </span>
            </div>
            {confirming === passkey.id ? (
              <RemoveConfirm
                passkey={passkey}
                busy={busy !== null}
                onCancel={() => setConfirming(null)}
                onRemove={() => change("remove", () => removePasskey(passkey.id))}
              />
            ) : null}
          </Fragment>
        ))}
      </div>
      {last ? (
        <p className="sub2 sec-note">The last passkey cannot be removed: add another one first.</p>
      ) : null}
      {error ? (
        <p className="sec-note sec-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
