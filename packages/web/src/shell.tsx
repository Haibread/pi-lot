import {
  type ClientApproval,
  type ClientPolicyChange,
  type ClientSession,
  type ClientWorkstation,
  FEEDBACK_COMMENT_MAX,
  type Feedback,
  type Proposal,
} from "@pi-lot/protocol";
import {
  Activity,
  Contrast,
  LayoutGrid,
  LogOut,
  MessageSquare,
  Send,
  Server,
  ShieldCheck,
  ThumbsDown,
  ThumbsUp,
  X,
} from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import logo from "../../../docs/images/logo.svg";
import type { ChatState, Entry } from "./chat.ts";
import {
  enrolled,
  isActive,
  money,
  NEEDS_APPROVAL,
  overBudget,
  pendingEnrolments,
  type StatusView,
  sessionStatus,
  sessionTitle,
  spend,
  spendAgainstBudget,
  workstationStatus,
} from "./model.ts";
import { policyTitle } from "./policy.tsx";
import { href, type Route, TAB_OF, type Tab } from "./route.ts";
import { Badge, StatusGlyph } from "./ui.tsx";

const TABS: Array<{ tab: Tab; label: string; icon: ReactNode }> = [
  { tab: "overview", label: "Overview", icon: <LayoutGrid className="icon" aria-hidden="true" /> },
  { tab: "live", label: "Live", icon: <Activity className="icon" aria-hidden="true" /> },
  {
    tab: "approval",
    label: "Approvals",
    icon: <ShieldCheck className="icon" aria-hidden="true" />,
  },
  { tab: "workstations", label: "Machines", icon: <Server className="icon" aria-hidden="true" /> },
];

const CONNECTED: StatusView = { glyph: "run", word: "Connected", tone: null, pulse: false };
const RECONNECTING: StatusView = { glyph: "lost", word: "Reconnecting…", tone: "red", pulse: true };

function current(route: Route, tab: Tab): "page" | undefined {
  return TAB_OF[route.view] === tab ? "page" : undefined;
}

export function TabLinks({
  route,
  approvals,
  className,
}: {
  route: Route;
  approvals: number;
  className: string;
}) {
  return (
    <nav className={className} aria-label="Sections">
      {TABS.map(({ tab, label, icon }) => (
        <a key={tab} href={href(tab)} aria-current={current(route, tab)}>
          {icon}
          {label}
          {tab === "approval" ? (
            <Badge n={approvals} tone="amber" label={`${approvals} pending`} />
          ) : null}
        </a>
      ))}
    </nav>
  );
}

export function Header({
  route,
  state,
  onChat,
  onTheme,
  onSignOut,
}: {
  route: Route;
  state: ChatState;
  onChat: () => void;
  onTheme: () => void;
  onSignOut: () => void;
}) {
  const link = state.connected ? CONNECTED : RECONNECTING;
  const spent = spendAgainstBudget(state.budget, state.sessions);
  const quiet = state.budget?.quietHours ?? null;
  return (
    <header className="top">
      <div className="brand-zone">
        <a className="brand" href={href("overview")} aria-label="pi-lot overview">
          <img src={logo} alt="" />
          pi-lot
        </a>
      </div>
      <TabLinks route={route} approvals={state.approvals.length} className="tabs-top" />
      <div className="status">
        <span className={link.tone ? `s-item s-link ${link.tone}` : "s-item s-link"}>
          <StatusGlyph status={link} />
          <span className="s-word">{link.word}</span>
        </span>
        <a
          className={overBudget(state.budget) ? "s-item s-spend red" : "s-item s-spend"}
          href={href("overview")}
        >
          <span className="s-word">Spend</span> <b>{spent}</b>
        </a>
        {quiet ? (
          <a className="s-item s-quiet" href={href("overview")}>
            <span className="s-word">Quiet hours</span> <b>{quiet.on ? "on" : "off"}</b>
          </a>
        ) : null}
        <a className="s-item s-appr" href={href("approval")}>
          Approvals <b>{state.approvals.length}</b>
        </a>
      </div>
      <div className="top-actions">
        <button
          type="button"
          className="btn btn-ghost btn-icon chat-btn"
          aria-expanded={state.chatOpen}
          aria-label={state.unread > 0 ? `Hub chat, ${state.unread} unread` : "Hub chat"}
          onClick={onChat}
        >
          <MessageSquare className="icon" aria-hidden="true" />
          <span className="lbl">Chat</span>
          <Badge n={state.unread} />
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          aria-label="Switch theme"
          onClick={onTheme}
        >
          <Contrast className="icon" aria-hidden="true" />
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          aria-label="Sign out"
          title="Sign out"
          onClick={onSignOut}
        >
          <LogOut className="icon" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}

function RailItem({
  to,
  status,
  name,
  meta,
  metaTone,
  active,
  className,
}: {
  to: string;
  status: StatusView;
  name: string;
  meta: string;
  metaTone?: string | null;
  active: boolean;
  className?: string;
}) {
  return (
    <a
      className={className ? `ri ${className}` : "ri"}
      href={to}
      aria-current={active ? "page" : undefined}
      title={`${name} · ${meta}`}
    >
      <StatusGlyph status={status} />
      <span className="nm">{name}</span>
      <span className={metaTone ? `rm ${metaTone}` : "rm"}>{meta}</span>
    </a>
  );
}

export function Rail({
  route,
  approvals,
  workstations,
  policies,
  proposals,
  sessions,
}: {
  route: Route;
  approvals: ClientApproval[];
  workstations: ClientWorkstation[];
  policies: ClientPolicyChange[];
  proposals: Proposal[];
  sessions: ClientSession[];
}) {
  const pending = pendingEnrolments(workstations);
  const needs = approvals.length + pending.length + policies.length + proposals.length;
  const machines = enrolled(workstations);
  const online = machines.filter((w) => w.online).length;
  const at = (view: Route["view"], id: string) => route.view === view && route.id === id;
  return (
    <nav className="rail" aria-label="Needs you and workstations">
      <div className="rail-scroll">
        <div className="rail-sec">
          <div className="rail-h">
            <span>Needs you</span>
            <Badge n={needs} tone="amber" />
          </div>
          {needs === 0 ? <p className="rail-empty">Nothing needs you.</p> : null}
          {approvals.map((a) => (
            <RailItem
              key={a.requestId}
              to={href("approval", a.requestId)}
              status={NEEDS_APPROVAL}
              name={a.rule.description}
              meta={a.sessionId}
              active={at("approval", a.requestId)}
            />
          ))}
          {policies.map((change) => (
            <RailItem
              key={change.workstation}
              to={href("policy", change.workstation)}
              status={NEEDS_APPROVAL}
              name={policyTitle(change)}
              meta={change.version ?? "policy.yaml"}
              active={at("policy", change.workstation)}
            />
          ))}
          {proposals.map((proposal) => (
            <RailItem
              key={proposal.id}
              to={href("proposal", proposal.id)}
              status={NEEDS_APPROVAL}
              name={proposal.summary}
              meta={proposal.id}
              active={at("proposal", proposal.id)}
            />
          ))}
          {pending.map((w) => (
            <RailItem
              key={w.publicKey}
              to={href("enrol", w.code)}
              status={workstationStatus(w)}
              name={`Enrol ${w.name}`}
              meta={w.code}
              active={at("enrol", w.code)}
            />
          ))}
        </div>
        <div className="rail-sec">
          <div className="rail-h">
            <span>Workstations</span>
            <span className="num">
              {online} of {machines.length} online
            </span>
          </div>
          {machines.length === 0 ? <p className="rail-empty">No workstation is enrolled.</p> : null}
          {machines.map((w) => {
            const status = workstationStatus(w);
            const on = sessions.filter((s) => s.workstation === w.name && isActive(s));
            return (
              <div key={w.publicKey}>
                <RailItem
                  to={href("workstations")}
                  status={status}
                  name={w.name}
                  meta={
                    w.online
                      ? money(spend(sessions.filter((s) => s.workstation === w.name)))
                      : status.word
                  }
                  active={false}
                  className={w.online ? "ws" : "ws off"}
                />
                {on.length > 0 ? (
                  <div className="kids">
                    {on.map((s) => {
                      const st = sessionStatus(s, approvals);
                      return (
                        <RailItem
                          key={s.sessionId}
                          to={href("live", s.sessionId)}
                          status={st}
                          name={sessionTitle(s)}
                          meta={st.word}
                          metaTone={st.tone}
                          active={at("live", s.sessionId)}
                        />
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </nav>
  );
}

type Rate = (id: number, feedback: Feedback | null) => void;

function Rating({ id, feedback, onRate }: { id: number; feedback: Feedback | null; onRate: Rate }) {
  const [comment, setComment] = useState(feedback?.comment ?? "");
  const choose = (rating: Feedback["rating"]) =>
    onRate(id, feedback?.rating === rating ? null : { rating, comment: feedback?.comment ?? null });
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (feedback) {
      onRate(id, {
        rating: feedback.rating,
        comment: comment.trim() === "" ? null : comment.trim(),
      });
    }
  };
  return (
    <div className="rating">
      <div className="rating-btns">
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          aria-label="Good reply"
          aria-pressed={feedback?.rating === "up"}
          onClick={() => choose("up")}
        >
          <ThumbsUp className="icon" aria-hidden="true" />
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          aria-label="Bad reply"
          aria-pressed={feedback?.rating === "down"}
          onClick={() => choose("down")}
        >
          <ThumbsDown className="icon" aria-hidden="true" />
        </button>
      </div>
      {feedback ? (
        <form className="rating-comment" onSubmit={save}>
          <label className="sr" htmlFor={`comment-${id}`}>
            Comment on this reply
          </label>
          <input
            id={`comment-${id}`}
            type="text"
            maxLength={FEEDBACK_COMMENT_MAX}
            placeholder="Comment (optional)"
            value={comment}
            onChange={(event) => setComment(event.target.value)}
          />
          <button type="submit" className="btn btn-secondary">
            Save
          </button>
        </form>
      ) : null}
    </div>
  );
}

function EntryView({ entry, onRate }: { entry: Entry; onRate: Rate }) {
  if (entry.kind === "notice" || entry.kind === "error") {
    return <li className={`notice notice-${entry.kind}`}>{entry.text}</li>;
  }
  return (
    <li className={entry.kind === "user" ? "msg me" : "msg"}>
      <span className="who">
        {entry.kind === "user" ? "You" : "Hub"}
        {entry.channel && entry.channel !== "web" ? ` · ${entry.channel}` : ""}
      </span>
      <p className="tx">{entry.text}</p>
      {entry.kind === "hub" && entry.id !== undefined ? (
        <Rating id={entry.id} feedback={entry.feedback ?? null} onRate={onRate} />
      ) : null}
    </li>
  );
}

export function ChatDrawer({
  state,
  onClose,
  onSend,
  onRate,
}: {
  state: ChatState;
  onClose: () => void;
  onSend: (text: string) => boolean;
  onRate: Rate;
}) {
  const [draft, setDraft] = useState("");
  const log = useRef<HTMLOListElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const entries = state.entries.length;
  useEffect(() => {
    input.current?.focus();
    // An Esc the approval sheet already took as a denial does not also close the chat.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);
  useEffect(() => {
    if (entries >= 0 && log.current) {
      log.current.scrollTop = log.current.scrollHeight;
    }
  }, [entries]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (text.length > 0 && onSend(text)) {
      setDraft("");
    }
  };
  return (
    <aside className="drawer" aria-labelledby="h-chat">
      <div className="drawer-h">
        <h2 id="h-chat">Hub chat</h2>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          aria-label="Close chat"
          onClick={onClose}
        >
          <X className="icon" aria-hidden="true" />
        </button>
      </div>
      <ol className="log" ref={log}>
        {state.entries.length === 0 ? (
          <li className="notice">Ask the hub about a repository on a workstation.</li>
        ) : null}
        {state.entries.map((entry, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: entries are append-only, so the index is stable
          <EntryView key={index} entry={entry} onRate={onRate} />
        ))}
        {state.waiting > 0 ? <li className="notice">Thinking…</li> : null}
      </ol>
      <form className="chat-compose" onSubmit={submit}>
        <label className="sr" htmlFor="chat-input">
          Message the hub
        </label>
        <textarea
          id="chat-input"
          ref={input}
          rows={1}
          value={draft}
          placeholder="Message"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              submit(event);
            }
          }}
        />
        <button
          type="submit"
          className="btn btn-secondary"
          disabled={!state.connected || draft.trim().length === 0}
        >
          <Send className="icon" aria-hidden="true" />
          Send
        </button>
      </form>
    </aside>
  );
}
