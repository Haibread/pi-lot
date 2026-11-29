import type { ContextUse, SessionTurn } from "@pi-lot/protocol";
import { type KeyboardEvent, type ReactNode, useEffect, useState } from "react";
import { duration, elapsedMs, type Glyph, type StatusView } from "./model.ts";

const SHAPES: Record<Glyph, ReactNode> = {
  run: <circle cx="6" cy="6" r="4.5" className="fill-run" />,
  idle: <circle cx="6" cy="6" r="4" className="stroke-idle" />,
  exit: <path d="m2.5 6.2 2.3 2.3 4.7-5" className="stroke-done" />,
  lost: <path d="m2.5 2.5 7 7M9.5 2.5l-7 7" className="stroke-fail" />,
  on: <rect x="2" y="2" width="8" height="8" rx="1.5" className="fill-run" />,
  off: <rect x="2" y="2" width="8" height="8" rx="1" className="stroke-idle dashed" />,
  pending: <path d="M6 1.2 10.8 6 6 10.8 1.2 6Z" className="fill-wait" />,
};

export function StatusGlyph({ status, className }: { status: StatusView; className?: string }) {
  return (
    <svg
      className={`glyph${status.pulse ? " pulse" : ""}${className ? ` ${className}` : ""}`}
      viewBox="0 0 12 12"
      aria-hidden="true"
    >
      {SHAPES[status.glyph]}
    </svg>
  );
}

export function Word({ status }: { status: StatusView }) {
  return <span className={status.tone ?? undefined}>{status.word}</span>;
}

export function Pill({ status }: { status: StatusView }) {
  return (
    <span className={`pill pill-${status.glyph}`}>
      <StatusGlyph status={status} />
      {status.word}
    </span>
  );
}

export function Badge({ n, tone, label }: { n: number; tone?: "amber" | "dot"; label?: string }) {
  if (n === 0) {
    return null;
  }
  return (
    <span className={tone ? `badge badge-${tone}` : "badge"}>
      <span aria-hidden={label ? true : undefined}>{n}</span>
      {label ? <span className="sr">{label}</span> : null}
    </span>
  );
}

export function SectionHead({
  id,
  title,
  count,
  end,
}: {
  id: string;
  title: string;
  count?: ReactNode;
  end?: ReactNode;
}) {
  return (
    <div className="sec-h">
      <h2 id={id}>{title}</h2>
      {count === undefined ? null : <span className="count">{count}</span>}
      {end ? <span className="end">{end}</span> : null}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

// Session output is written by the session, so it is shown framed apart from anything pi-lot says.
export function Untrusted({ children, end }: { children: ReactNode; end?: ReactNode }) {
  return (
    <div className="frame">
      <div className="frame-h">
        <span>session output · untrusted</span>
        {end ? <span className="end">{end}</span> : null}
      </div>
      <div className="frame-b">{children}</div>
    </div>
  );
}

export function useNow(ticking: boolean): number {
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

export function Elapsed({ turn, running }: { turn: SessionTurn | null; running: boolean }) {
  const live = running && turn !== null && turn.endedAt === null;
  const now = useNow(live);
  const ms = elapsedMs(turn, running, now);
  return <>{ms === null ? "—" : duration(ms)}</>;
}

export function ContextMeter({ context }: { context: ContextUse | null }) {
  const percent = context?.percent == null ? null : Math.round(context.percent);
  return (
    <>
      {percent === null ? "—" : `${percent}%`}
      <span className="meter" aria-hidden="true">
        <i style={{ width: `${Math.min(100, percent ?? 0)}%` }} />
      </span>
    </>
  );
}

// A focused button fires on Enter; on a button that enrols a workstation, Enter does nothing.
export function ignoreEnter(event: KeyboardEvent) {
  if (event.key === "Enter") {
    event.preventDefault();
  }
}
