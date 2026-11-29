import type {
  ClientActivity,
  ClientSession,
  ClientTurn,
  ContextUse,
  Delivery,
  StreamEvent,
} from "@pi-lot/protocol";
import {
  ChevronRight,
  FileText,
  Folder,
  FolderOpen,
  type LucideIcon,
  Pencil,
  Search,
  SendHorizontal,
  Server,
  Square,
  Terminal,
  Wrench,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import {
  clockTime,
  count,
  duration,
  elapsedMs,
  firstLine,
  followed,
  isActive,
  money,
  sessionStatus,
  sessionTitle,
  tokenCount,
} from "./model.ts";
import {
  Badge,
  ContextMeter,
  Empty,
  Pill,
  SectionHead,
  StatusGlyph,
  Untrusted,
  useNow,
  Word,
} from "./ui.tsx";

export type SendToSession = (sessionId: string, text: string, delivery: Delivery) => void;

const DELIVERY_HINTS: Record<Delivery, string> = {
  steer: "After the current tool calls",
  followUp: "When the session settles",
};

type Tool = { icon: LucideIcon; tile: "worker" | "session" | "config" };

const TOOLS: Record<string, Tool> = {
  bash: { icon: Terminal, tile: "session" },
  read: { icon: FileText, tile: "worker" },
  grep: { icon: Search, tile: "worker" },
  find: { icon: Search, tile: "worker" },
  ls: { icon: FolderOpen, tile: "worker" },
  edit: { icon: Pencil, tile: "config" },
  write: { icon: Pencil, tile: "config" },
};

const OTHER_TOOL: Tool = { icon: Wrench, tile: "worker" };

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
  const { icon: Icon, tile } = TOOLS[event.tool] ?? OTHER_TOOL;
  return (
    <details className="ev">
      <summary>
        {time}
        <span className={`tile tile-${tile} ic`}>
          <Icon className="icon" aria-hidden="true" />
        </span>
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

function TurnKpi({ turn, running }: { turn: ClientTurn; running: boolean }) {
  const live = running && turn.endedAt === null;
  const now = useNow(live);
  const ms = elapsedMs(turn, running, now);
  return (
    <div className="kpi">
      <span className="k">
        {live ? "Running" : "Last turn"}
        {turn.from === "terminal" ? " · from the terminal" : ""}
      </span>
      <span className="v">{ms === null ? "—" : duration(ms)}</span>
    </div>
  );
}

function ContextKpi({ context }: { context: ContextUse }) {
  return (
    <div className="kpi">
      <span className="k">Context of {tokenCount(context.window)}</span>
      <span className="v ctx">
        <ContextMeter context={context} />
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
        <SendHorizontal className="icon" aria-hidden="true" />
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
  activity: relayed,
  connected,
  send,
  abort,
}: {
  id: string | null;
  sessions: ClientSession[];
  activity: ClientActivity | null;
  connected: boolean;
  send: SendToSession;
  abort: (sessionId: string) => void;
}) {
  const [tab, setTab] = useState<"stream" | "where">("stream");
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
  const status = sessionStatus(session);
  const activity = relayed?.sessionId === session.sessionId ? relayed : null;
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
            <Server className="icon-sm" aria-hidden="true" />
            <span>{session.workstation}</span>
            <span aria-hidden="true">·</span>
            <Folder className="icon-sm" aria-hidden="true" />
            <span title={session.cwd}>{session.cwd}</span>
          </div>
          <div className="kpis">
            <div className="kpi">
              <span className="k">Status</span>
              <span className="v">
                <Pill status={status} />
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
              <Square className="icon" aria-hidden="true" />
              Abort
            </button>
          </div>
        </div>
        <div className="seg-tabs" role="tablist" aria-label="Session view">
          {(["stream", "where"] as const).map((option) => (
            <button
              key={option}
              type="button"
              role="tab"
              aria-selected={tab === option}
              onClick={() => setTab(option)}
            >
              {option === "stream" ? "Stream" : "Where"}
            </button>
          ))}
        </div>
        <div className="live-stream" role="tabpanel" aria-label="Stream">
          <Untrusted end={<Word status={status} />}>
            <Stream session={session} activity={activity} />
          </Untrusted>
        </div>
        <aside className="live-side" role="tabpanel" aria-label="Where">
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
