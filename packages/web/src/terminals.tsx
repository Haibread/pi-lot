import { type FormEvent, Fragment, useCallback, useEffect, useState } from "react";
import { createTerminal, fetchTerminals, revokeTerminal, type TerminalView } from "./auth.tsx";
import { dayTime, type StatusView } from "./model.ts";
import { SectionHead, StatusGlyph } from "./ui.tsx";

const CONNECTED: StatusView = { glyph: "on", word: "Connected", tone: null, pulse: false };
const OFFLINE: StatusView = { glyph: "off", word: "Not connected", tone: null, pulse: false };

function CreateForm({
  busy,
  onCancel,
  onCreate,
}: {
  busy: boolean;
  onCancel: () => void;
  onCreate: (name: string) => void;
}) {
  const [name, setName] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim() !== "") {
      onCreate(name.trim());
    }
  };
  return (
    <form className="form-row" onSubmit={submit}>
      <label htmlFor="terminal-name" className="sr">
        Terminal name
      </label>
      <input
        id="terminal-name"
        className="field"
        value={name}
        maxLength={64}
        placeholder="Name, e.g. laptop"
        autoComplete="off"
        onChange={(event) => setName(event.target.value)}
      />
      <button type="button" className="btn btn-secondary" disabled={busy} onClick={onCancel}>
        Cancel
      </button>
      <button type="submit" className="btn btn-primary" disabled={busy || name.trim() === ""}>
        {busy ? "Waiting for the passkey…" : "Create with a passkey"}
      </button>
    </form>
  );
}

function CreatedToken({
  name,
  token,
  onDone,
}: {
  name: string;
  token: string;
  onDone: () => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="form-row token-row" role="status">
      <p>
        Token for <b>{name}</b>. It is shown once: save it in a file only you can read.
      </p>
      <code className="token">{token}</code>
      <button
        type="button"
        className="btn btn-secondary"
        onClick={() => navigator.clipboard.writeText(token).then(() => setCopied(true))}
      >
        {copied ? "Copied" : "Copy"}
      </button>
      <button type="button" className="btn btn-secondary" onClick={onDone}>
        Done
      </button>
    </div>
  );
}

function RevokeConfirm({
  terminal,
  busy,
  onCancel,
  onRevoke,
}: {
  terminal: TerminalView;
  busy: boolean;
  onCancel: () => void;
  onRevoke: () => void;
}) {
  return (
    <div className="confirm-row">
      <p>
        Revoke the token of {terminal.name}?{" "}
        {terminal.connected ? "Its terminal is disconnected now and" : "It"} stops working.
      </p>
      <button type="button" className="btn btn-secondary" disabled={busy} onClick={onCancel}>
        Keep
      </button>
      <button type="button" className="btn btn-danger" disabled={busy} onClick={onRevoke}>
        Revoke token
      </button>
    </div>
  );
}

export function TerminalsSection({ devNoAuth }: { devNoAuth: boolean }) {
  const [terminals, setTerminals] = useState<TerminalView[]>([]);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ name: string; token: string } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    () =>
      fetchTerminals()
        .then(setTerminals)
        .catch(() => setError("The terminals could not be loaded.")),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const create = async (name: string) => {
    setBusy(true);
    setError(null);
    const result = await createTerminal(name);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setCreating(false);
    setCreated({ name: result.name, token: result.token });
    await load();
  };
  const revoke = async (id: string) => {
    setBusy(true);
    setError(null);
    const failed = await revokeTerminal(id);
    setBusy(false);
    setError(failed);
    if (!failed) {
      setConfirming(null);
      await load();
    }
  };

  return (
    <section className="sec" aria-labelledby="h-tm">
      <SectionHead
        id="h-tm"
        title="Terminals"
        count={terminals.length}
        end={
          devNoAuth ? null : (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={creating || busy}
              aria-expanded={creating}
              onClick={() => {
                setCreated(null);
                setCreating(true);
              }}
            >
              Create a token
            </button>
          )
        }
      />
      {creating ? (
        <CreateForm busy={busy} onCancel={() => setCreating(false)} onCreate={create} />
      ) : null}
      {created ? (
        <CreatedToken name={created.name} token={created.token} onDone={() => setCreated(null)} />
      ) : null}
      <div className="rows tpk">
        <div className="row row-head" aria-hidden="true">
          <span />
          <span>Terminal</span>
          <span className="c-ad">Created</span>
          <span className="c-us">Last used</span>
          <span className="c-ac" />
        </div>
        {terminals.map((terminal) => (
          <Fragment key={terminal.id}>
            <div className="row">
              <StatusGlyph status={terminal.connected ? CONNECTED : OFFLINE} className="c-g" />
              <span className="cell c-nm">
                {terminal.name}
                {terminal.connected ? <span className="here"> · connected</span> : null}
              </span>
              <span className="cell c-ad">{dayTime(terminal.createdAt)}</span>
              <span className="cell c-us">{dayTime(terminal.lastUsedAt)}</span>
              <span className="cell c-ac">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={busy}
                  aria-label={`Revoke the token of ${terminal.name}…`}
                  aria-expanded={confirming === terminal.id}
                  onClick={() => setConfirming(confirming === terminal.id ? null : terminal.id)}
                >
                  Revoke…
                </button>
              </span>
              <span className="cell c-mt sub2">
                Created {dayTime(terminal.createdAt)} · last used {dayTime(terminal.lastUsedAt)}
              </span>
            </div>
            {confirming === terminal.id ? (
              <RevokeConfirm
                terminal={terminal}
                busy={busy}
                onCancel={() => setConfirming(null)}
                onRevoke={() => revoke(terminal.id)}
              />
            ) : null}
          </Fragment>
        ))}
      </div>
      <p className="sub2 sec-note">
        A terminal follows a session and sends it messages. It cannot change anything here.
        {devNoAuth
          ? " This hub runs without authentication: a terminal connects with no token."
          : ""}
      </p>
      {error ? (
        <p className="sec-note sec-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
