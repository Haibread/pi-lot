import { type ApprovalAnswer, ClientOutput } from "@pi-lot/protocol";
import { type FormEvent, useCallback, useEffect, useReducer, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import logo from "../../../docs/images/logo.svg";
import { ApprovalSheet } from "./approval.tsx";
import { type AuthState, fetchAuthState, SignIn, signOut } from "./auth.tsx";
import { chatReducer, type Entry, initialChat } from "./chat.ts";
import { type Decide, EnrolmentSheet, Machines } from "./workstations.tsx";

const RECONNECT_MS = 2000;

function socketUrl(): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${location.host}/client`;
}

function EntryView({ entry }: { entry: Entry }) {
  return <li className={`entry entry-${entry.kind}`}>{entry.text}</li>;
}

function Chat({ onSignedOut }: { onSignedOut: () => void }) {
  const [state, dispatch] = useReducer(chatReducer, initialChat);
  const [draft, setDraft] = useState("");
  const socket = useRef<WebSocket | null>(null);

  useEffect(() => {
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      const ws = new WebSocket(socketUrl());
      socket.current = ws;
      ws.onopen = () => dispatch({ type: "connection", connected: true });
      ws.onmessage = (message) => {
        const output = ClientOutput.safeParse(JSON.parse(String(message.data)));
        if (output.success) {
          dispatch({ type: "received", output: output.data });
        }
      };
      ws.onclose = async () => {
        dispatch({ type: "connection", connected: false });
        if (closed) {
          return;
        }
        const auth = await fetchAuthState().catch(() => null);
        if (auth && !auth.authenticated) {
          onSignedOut();
          return;
        }
        retry = setTimeout(connect, RECONNECT_MS);
      };
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      socket.current?.close();
    };
  }, [onSignedOut]);

  const decide: Decide = (publicKey, decision) => {
    socket.current?.send(JSON.stringify({ type: "workstation.decide", publicKey, decision }));
  };

  const answer = (reply: ApprovalAnswer) => {
    socket.current?.send(JSON.stringify({ type: "approval.answer", ...reply }));
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (text.length === 0 || socket.current?.readyState !== WebSocket.OPEN) {
      return;
    }
    socket.current.send(JSON.stringify({ type: "message", text }));
    dispatch({ type: "sent", text });
    setDraft("");
  };

  return (
    <main>
      <header>
        <h1 className="brand">
          <img src={logo} alt="" />
          pi-lot
        </h1>
        <div className="header-end">
          <span className={state.connected ? "status online" : "status offline"}>
            {state.connected ? "Connected" : "Reconnecting…"}
          </span>
          <button
            type="button"
            className="button-ghost"
            onClick={async () => {
              await signOut();
              onSignedOut();
            }}
          >
            Sign out
          </button>
        </div>
      </header>
      {state.workstations
        .filter((w) => w.status === "pending")
        .map((workstation) => (
          <EnrolmentSheet key={workstation.publicKey} workstation={workstation} decide={decide} />
        ))}
      <Machines workstations={state.workstations} decide={decide} />
      {state.approvals.length > 0 ? (
        <div className="approvals">
          {state.approvals.map((approval) => (
            <ApprovalSheet key={approval.requestId} approval={approval} answer={answer} />
          ))}
        </div>
      ) : null}
      <ol className="entries">
        {state.entries.map((entry, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: entries are append-only, so the index is stable
          <EntryView key={index} entry={entry} />
        ))}
        {state.waiting > 0 ? <li className="entry entry-waiting">Thinking…</li> : null}
      </ol>
      <form onSubmit={submit}>
        <textarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              submit(event);
            }
          }}
          placeholder="Message"
          rows={2}
        />
        <button type="submit" disabled={!state.connected || draft.trim().length === 0}>
          Send
        </button>
      </form>
    </main>
  );
}

function App() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const refresh = useCallback(() => {
    fetchAuthState()
      .then(setAuth)
      .catch(() => setAuth(null));
  }, []);
  useEffect(() => {
    refresh();
  }, [refresh]);

  if (auth?.authenticated) {
    return <Chat onSignedOut={refresh} />;
  }
  return (
    <main>
      <header>
        <h1 className="brand">
          <img src={logo} alt="" />
          pi-lot
        </h1>
      </header>
      {auth ? <SignIn state={auth} onSignedIn={refresh} /> : <p className="status">Loading…</p>}
    </main>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(<App />);
}
