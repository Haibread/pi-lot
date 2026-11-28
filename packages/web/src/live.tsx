import type {
  Changes,
  ClientActivity,
  ClientApproval,
  ClientSession,
  ContextUse,
  Delivery,
  SessionTurn,
  StreamEvent,
} from "@pi-lot/protocol";
import {
  ChevronRight,
  CircleStop,
  FileDiff,
  FileText,
  Folder,
  FolderOpen,
  type LucideIcon,
  Pencil,
  Search,
  Send,
  Terminal,
  Wrench,
} from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import {
  clockTime,
  count,
  duration,
  firstLine,
  followed,
  isActive,
  lineTotals,
  money,
  sessionStatus,
  sessionTitle,
  splitPath,
  tokenCount,
} from "./model.ts";
import { href } from "./route.ts";
import { Badge, Empty, SectionHead, StatusGlyph, Untrusted, Word } from "./ui.tsx";

export type SendToSession = (sessionId: string, text: string, delivery: Delivery) => void;

const DELIVERY_HINTS: Record<Delivery, string> = {
  steer: "After the current tool calls",
  followUp: "When the session settles",
};

const TOOL_ICONS: Record<string, LucideIcon> = {
  bash: Terminal,
  read: FileText,
  grep: Search,
  find: Search,
  ls: FolderOpen,
  edit: Pencil,
  write: Pencil,
};

function toolResult(event: Extract<StreamEvent, { kind: "tool" }>): string {
  const line = firstLine(event.output);
  if (event.status === "running") {
    return "running";
  }
  if (event.status === "error") {
    return line ? `failed · ${line}` : "failed";
  }
  return line || "done";
}

function Event({ event }: { event: StreamEvent }) {
  const time = <time dateTime={event.at}>{clockTime(event.at)}</time>;
  if (event.kind === "text") {
    return (
      <div className="ev-text">
        {time}
        <p className="frame-text">{event.text}</p>
      </div>
    );
  }
  const Icon = TOOL_ICONS[event.tool] ?? Wrench;
  return (
    <details className="ev">
      <summary>
        {time}
        <Icon className="icon ic" aria-hidden="true" />
        <span className="tn">{event.tool}</span>
        <span className="ta" title={event.input}>
          {event.input}
        </span>
        <span className={event.status === "error" ? "tr red" : "tr"}>{toolResult(event)}</span>
        <ChevronRight className="icon chv" aria-hidden="true" />
      </summary>
      {event.output ? <pre>{event.output}</pre> : null}
    </details>
  );
}

function Stream({
  session,
  activity,
}: {
  session: ClientSession;
  activity: ClientActivity | null;
}) {
  if (activity && (activity.events.length > 0 || activity.earlier > 0)) {
    return (
      <>
        {activity.earlier > 0 ? (
          <p className="earlier">{count(activity.earlier, "earlier event")} not shown</p>
        ) : null}
        {activity.events.map((event, index) => (
          <Event key={event.kind === "tool" ? event.id : `${event.at}-${index}`} event={event} />
        ))}
      </>
    );
  }
  if (session.result) {
    return <p className="frame-text">{session.result}</p>;
  }
  return <p className="frame-empty">The session's tool calls and messages show here as it runs.</p>;
}

function Diff({ added, removed }: { added: number | null; removed: number | null }) {
  if (added === null || removed === null) {
    return <span className="diffn muted">binary</span>;
  }
  return (
    <span className="diffn">
      <span className="add">+{added}</span> <span className="del">−{removed}</span>
    </span>
  );
}

function ChangesList({ changes }: { changes: Changes | null }) {
  const totals = changes ? lineTotals(changes) : null;
  return (
    <>
      <SectionHead
        id="h-chg"
        title="Changes"
        {...(changes ? { count: count(changes.total, "file") } : {})}
        {...(totals && changes?.total ? { end: <Diff {...totals} /> } : {})}
      />
      {changes === null ? (
        <Empty>No changes reported for this session.</Empty>
      ) : changes.total === 0 ? (
        <Empty>No file changed.</Empty>
      ) : (
        <div className="rows chg">
          {changes.files.map((file) => {
            const [name, dir] = splitPath(file.path);
            return (
              <div className={dir ? "row two" : "row"} key={file.path} title={file.path}>
                <FileDiff className="icon ic" aria-hidden="true" />
                <span className="cell">
                  <span className="mono name">{name}</span>
                  {dir ? <span className="mono muted dir">{dir}</span> : null}
                </span>
                <Diff added={file.added} removed={file.removed} />
              </div>
            );
          })}
          {changes.total > changes.files.length ? (
            <p className="more">{count(changes.total - changes.files.length, "more file")}</p>
          ) : null}
        </div>
      )}
    </>
  );
}

function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) {
      return;
    }
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

function TurnKpi({ turn, running }: { turn: SessionTurn; running: boolean }) {
  const live = running && turn.endedAt === null;
  const now = useNow(live);
  const start = Date.parse(turn.startedAt);
  const end = turn.endedAt === null ? (live ? now : null) : Date.parse(turn.endedAt);
  return (
    <div className="kpi">
      <span className="k">{live ? "Running" : "Last turn"}</span>
      <span className="v">{end === null ? "—" : duration(end - start)}</span>
    </div>
  );
}

function ContextKpi({ context }: { context: ContextUse }) {
  const percent = context.percent === null ? null : Math.round(context.percent);
  return (
    <div className="kpi">
      <span className="k">Context of {tokenCount(context.window)}</span>
      <span className="v ctx">
        {percent === null ? "—" : `${percent}%`}
        <span className="meter" aria-hidden="true">
          <i style={{ width: `${Math.min(100, percent ?? 0)}%` }} />
        </span>
      </span>
    </div>
  );
}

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
  activity: relayed,
  connected,
  send,
  abort,
}: {
  id: string | null;
  sessions: ClientSession[];
  approvals: ClientApproval[];
  activity: ClientActivity | null;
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
  const activity = relayed?.sessionId === session.sessionId ? relayed : null;
  const changes = activity?.changes ?? null;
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
            {activity?.turn ? (
              <TurnKpi turn={activity.turn} running={session.status === "running"} />
            ) : null}
            {activity?.context ? <ContextKpi context={activity.context} /> : null}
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
              {option === "stream" ? (
                "Stream"
              ) : (
                <>
                  Changes <Badge n={changes?.total ?? 0} />
                </>
              )}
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
            <Stream session={session} activity={activity} />
          </Untrusted>
        </div>
        <aside className="live-changes" role="tabpanel" aria-label="Changes">
          <ChangesList changes={changes} />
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
