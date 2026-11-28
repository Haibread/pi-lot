import type { ClientApproval, ClientSession, Delivery } from "@pi-lot/protocol";
import { CircleStop, Folder, Send } from "lucide-react";
import { type FormEvent, useState } from "react";
import { followed, isActive, money, sessionStatus, sessionTitle } from "./model.ts";
import { href } from "./route.ts";
import { Empty, SectionHead, StatusGlyph, Untrusted, Word } from "./ui.tsx";

export type SendToSession = (sessionId: string, text: string, delivery: Delivery) => void;

const DELIVERY_HINTS: Record<Delivery, string> = {
  steer: "After the current tool calls",
  followUp: "When the session settles",
};

function Composer({
  session,
  connected,
  send,
}: {
  session: ClientSession;
  connected: boolean;
  send: SendToSession;
}) {
  const [draft, setDraft] = useState("");
  const [delivery, setDelivery] = useState<Delivery>("steer");
  const open = connected && isActive(session);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!open || text.length === 0) {
      return;
    }
    send(session.sessionId, text, delivery);
    setDraft("");
  };
  const word = delivery === "steer" ? "Steer" : "Follow-up";
  return (
    <form className="composer" onSubmit={submit}>
      <label className="sr" htmlFor="live-input">
        Message to {session.sessionId}
      </label>
      <textarea
        id="live-input"
        rows={1}
        value={draft}
        disabled={!open}
        placeholder={
          open ? `Message ${session.sessionId}` : "This session no longer takes messages"
        }
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) {
            submit(event);
          }
        }}
      />
      <button
        type="submit"
        className="btn btn-primary send"
        disabled={!open || draft.trim().length === 0}
      >
        <Send className="icon" aria-hidden="true" />
        <span>{word}</span>
      </button>
      <div className="segw">
        <div className="seg" role="radiogroup" aria-label="Delivery">
          {(["steer", "followUp"] as const).map((option) => (
            <label key={option} title={DELIVERY_HINTS[option]}>
              <input
                type="radio"
                name="delivery"
                value={option}
                checked={delivery === option}
                onChange={() => setDelivery(option)}
              />
              {option === "steer" ? "Steer" : "Follow-up"}
            </label>
          ))}
        </div>
        <span className="hint">{DELIVERY_HINTS[delivery]}</span>
      </div>
    </form>
  );
}

export function LiveView({
  id,
  sessions,
  approvals,
  connected,
  send,
  abort,
}: {
  id: string | null;
  sessions: ClientSession[];
  approvals: ClientApproval[];
  connected: boolean;
  send: SendToSession;
  abort: (sessionId: string) => void;
}) {
  const [tab, setTab] = useState<"stream" | "changes">("stream");
  const session = followed(sessions, id);
  if (!session) {
    return (
      <section className="view" aria-labelledby="h-live">
        <div className="page">
          <div className="phead">
            <h1 id="h-live">Live</h1>
          </div>
          <Empty>
            {id === null
              ? "No session is active. Ask the hub in Chat to start one."
              : `The hub does not know session ${id}.`}
          </Empty>
        </div>
      </section>
    );
  }
  const status = sessionStatus(session, approvals);
  const approval = approvals.find((a) => a.sessionId === session.sessionId);
  return (
    <section className="view" aria-labelledby="h-live">
      <div className="live" data-tab={tab}>
        <div className="live-head">
          <div className="lh-t">
            <StatusGlyph status={status} />
            <h1 id="h-live">{sessionTitle(session)}</h1>
            <span className="id">{session.sessionId}</span>
          </div>
          <div className="lh-m">
            <span>{session.workstation}</span>
            <span aria-hidden="true">·</span>
            <Folder className="icon-sm" aria-hidden="true" />
            <span title={session.cwd}>{session.cwd}</span>
          </div>
          <div className="kpis">
            <div className="kpi">
              <span className="k">Status</span>
              <span className="v">
                <Word status={status} />
              </span>
            </div>
            <div className="kpi">
              <span className="k">Cost</span>
              <span className="v mono">{money(session.cost)}</span>
            </div>
          </div>
          <div className="lh-ab">
            <button
              type="button"
              className="btn btn-danger"
              disabled={!connected || !isActive(session)}
              onClick={() => abort(session.sessionId)}
            >
              <CircleStop className="icon" aria-hidden="true" />
              Abort
            </button>
          </div>
        </div>
        <div className="seg-tabs" role="tablist" aria-label="Session view">
          {(["stream", "changes"] as const).map((option) => (
            <button
              key={option}
              type="button"
              role="tab"
              aria-selected={tab === option}
              onClick={() => setTab(option)}
            >
              {option === "stream" ? "Stream" : "Changes"}
            </button>
          ))}
        </div>
        <div className="live-stream" role="tabpanel" aria-label="Stream">
          {approval ? (
            <p className="live-wait">
              <span className="amber">Waiting for your approval</span> ·{" "}
              <a className="link" href={href("approval", approval.requestId)}>
                Review
              </a>
            </p>
          ) : null}
          <Untrusted end={<Word status={status} />}>
            {session.result ? (
              <p className="frame-text">{session.result}</p>
            ) : (
              <p className="frame-empty">The session's result shows here when it settles.</p>
            )}
          </Untrusted>
        </div>
        <aside className="live-changes" role="tabpanel" aria-label="Changes">
          <SectionHead id="h-chg" title="Changes" />
          <Empty>The workstation does not report file changes.</Empty>
          <section className="sec" aria-labelledby="h-where">
            <SectionHead id="h-where" title="Where" />
            <dl className="facts stack">
              <dt>Workstation</dt>
              <dd className="mono">{session.workstation}</dd>
              <dt>Directory</dt>
              <dd className="mono">{session.cwd}</dd>
            </dl>
          </section>
        </aside>
        <Composer key={session.sessionId} session={session} connected={connected} send={send} />
      </div>
    </section>
  );
}
