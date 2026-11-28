import {
  type ApprovalAnswer,
  type ClientInput,
  ClientOutput,
  type Delivery,
  type Feedback,
} from "@pi-lot/protocol";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import logo from "../../../docs/images/logo.svg";
import { ApprovalView } from "./approval.tsx";
import {
  type AuthState,
  confirmThenSend,
  fetchAuthState,
  recovering,
  SignIn,
  signOut,
  useHash,
} from "./auth.tsx";
import { chatReducer, hubReplies, initialChat } from "./chat.ts";
import { LiveView } from "./live.tsx";
import { followed } from "./model.ts";
import { OverviewView, ReplyView } from "./overview.tsx";
import { type ApprovePolicy, PolicyView } from "./policy.tsx";
import { type ApplyProposal, ProposalView } from "./proposal.tsx";
import { parseRoute, type Route } from "./route.ts";
import { ChatDrawer, Header, Rail, TabLinks } from "./shell.tsx";
import { type Decide, EnrolView, MachinesView, type RevokeGrant } from "./workstations.tsx";

const RECONNECT_MS = 2000;
const THEME_KEY = "pi-lot-theme";

function socketUrl(): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${location.host}/client`;
}

function applyTheme(theme: string | null) {
  if (theme === "light" || theme === "dark") {
    document.documentElement.dataset.theme = theme;
  } else {
    delete document.documentElement.dataset.theme;
  }
}

function toggleTheme() {
  const set = document.documentElement.dataset.theme;
  const dark = set ? set === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  const next = dark ? "light" : "dark";
  localStorage.setItem(THEME_KEY, next);
  applyTheme(next);
}

function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(location.hash));
  useEffect(() => {
    const onHashChange = () => setRoute(parseRoute(location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  return route;
}

function Console({ onSignedOut }: { onSignedOut: () => void }) {
  const [state, dispatch] = useReducer(chatReducer, initialChat);
  const socket = useRef<WebSocket | null>(null);
  const route = useRoute();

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

  // The hub relays a session's activity to the page only while Live shows it.
  const following =
    route.view === "live" ? (followed(state.sessions, route.id)?.sessionId ?? null) : null;
  useEffect(() => {
    if (state.connected && socket.current?.readyState === WebSocket.OPEN) {
      const input: ClientInput = { type: "session.follow", sessionId: following };
      socket.current.send(JSON.stringify(input));
    }
  }, [following, state.connected]);

  const send = (input: ClientInput): boolean => {
    if (socket.current?.readyState !== WebSocket.OPEN) {
      return false;
    }
    socket.current.send(JSON.stringify(input));
    return true;
  };
  const decide: Decide = (publicKey, decision) => {
    send({ type: "workstation.decide", publicKey, decision });
  };
  const revoke: RevokeGrant = (publicKey, grant) => {
    send({ type: "approval.revoke", publicKey, ruleId: grant.rule.id, sessionId: grant.sessionId });
  };
  const answer = (reply: ApprovalAnswer) => {
    send({ type: "approval.answer", ...reply });
  };
  const approvePolicy: ApprovePolicy = ({ workstation, from, to }) =>
    confirmThenSend(() => send({ type: "policy.approve", workstation, from, to }));
  const applyProposal: ApplyProposal = async ({ id, hash, class: kind }) => {
    const apply = () => send({ type: "proposal.apply", id, hash });
    if (kind === "passkey") {
      return confirmThenSend(apply, hash);
    }
    return apply() ? null : "The hub is not connected. Try again.";
  };
  const sendToSession = (sessionId: string, text: string, delivery: Delivery) => {
    send({ type: "session.send", sessionId, text, delivery });
  };
  const abort = (sessionId: string) => {
    send({ type: "session.abort", sessionId });
  };
  const rate = (id: number, feedback: Feedback | null): void => {
    const input: ClientInput =
      feedback === null
        ? { type: "feedback", id, rating: null }
        : { type: "feedback", id, rating: feedback.rating, comment: feedback.comment ?? undefined };
    if (send(input)) {
      dispatch({ type: "rated", id, feedback });
    }
  };
  const message = (text: string): boolean => {
    if (!send({ type: "message", text })) {
      return false;
    }
    dispatch({ type: "sent", text });
    return true;
  };
  const replies = hubReplies(state);
  const closeChat = useCallback(() => dispatch({ type: "chat", open: false }), []);

  let view: React.ReactNode;
  switch (route.view) {
    case "overview":
      view = (
        <OverviewView
          approvals={state.approvals}
          workstations={state.workstations}
          policies={state.policies}
          proposals={state.proposals}
          sessions={state.sessions}
          budget={state.budget}
          replies={replies}
          waiting={state.waitingRequests}
          cancelWaiting={(id) => send({ type: "waiting.cancel", id })}
        />
      );
      break;
    case "reply":
      view = <ReplyView replies={replies} id={route.id} />;
      break;
    case "live":
      view = (
        <LiveView
          id={route.id}
          sessions={state.sessions}
          approvals={state.approvals}
          activity={state.activity}
          connected={state.connected}
          send={sendToSession}
          abort={abort}
        />
      );
      break;
    case "approval":
      view = (
        <ApprovalView
          id={route.id}
          approvals={state.approvals}
          resolved={state.resolved}
          sessions={state.sessions}
          answer={answer}
        />
      );
      break;
    case "workstations":
      view = (
        <MachinesView
          workstations={state.workstations}
          sessions={state.sessions}
          approvals={state.approvals}
          decide={decide}
          revoke={revoke}
        />
      );
      break;
    case "policy":
      view = <PolicyView workstation={route.id} changes={state.policies} approve={approvePolicy} />;
      break;
    case "proposal":
      view = (
        <ProposalView
          id={route.id}
          proposals={state.proposals}
          resolved={state.resolvedProposals}
          created={state.createdTerminal}
          apply={applyProposal}
          onSaved={() => dispatch({ type: "token.saved" })}
        />
      );
      break;
    case "enrol":
      view = (
        <EnrolView
          code={route.id}
          workstations={state.workstations}
          sessions={state.sessions}
          decide={decide}
        />
      );
      break;
  }

  return (
    <>
      <div className="app" data-view={route.view}>
        <Header
          route={route}
          state={state}
          onChat={() => dispatch({ type: "chat", open: !state.chatOpen })}
          onTheme={toggleTheme}
          onSignOut={async () => {
            await signOut();
            onSignedOut();
          }}
        />
        <Rail
          route={route}
          approvals={state.approvals}
          workstations={state.workstations}
          policies={state.policies}
          proposals={state.proposals}
          sessions={state.sessions}
        />
        <main className="main">{view}</main>
        <TabLinks route={route} approvals={state.approvals.length} className="tabbar" />
      </div>
      {state.chatOpen ? (
        <ChatDrawer state={state} onClose={closeChat} onSend={message} onRate={rate} />
      ) : null}
    </>
  );
}

function App() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [hash, readHash] = useHash();
  const refresh = useCallback(() => {
    readHash();
    fetchAuthState()
      .then(setAuth)
      .catch(() => setAuth(null));
  }, [readHash]);
  useEffect(() => {
    refresh();
  }, [refresh]);

  if (auth?.authenticated && !recovering(auth, hash)) {
    return <Console onSignedOut={refresh} />;
  }
  return (
    <div className="signed-out">
      <header className="signed-out-top">
        <span className="brand">
          <img src={logo} alt="" />
          pi-lot
        </span>
      </header>
      {auth ? <SignIn state={auth} onSignedIn={refresh} /> : <p className="empty">Loading…</p>}
    </div>
  );
}

applyTheme(localStorage.getItem(THEME_KEY));
const root = document.getElementById("root");
if (root) {
  createRoot(root).render(<App />);
}
