import type {
  ApprovalAnswer,
  ApprovalScope,
  ClientApproval,
  ClientSession,
} from "@pi-lot/protocol";
import { Ban, Check, Clock, Lock, TriangleExclamationPoint, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { OUTCOME_WORDS, type ResolvedApproval } from "./chat.ts";
import { count, shortTime } from "./model.ts";
import { href } from "./route.ts";
import { Empty, SectionHead, Untrusted } from "./ui.tsx";

const SCOPE_LABELS: Record<ApprovalScope, (workstation: string) => string> = {
  once: () => "Once",
  session: () => "For this session",
  always: (workstation) => `Always for this rule on ${workstation}`,
};

const RUN_LABELS: Record<ApprovalScope, (workstation: string) => string> = {
  once: (workstation) => `Run once on ${workstation}`,
  session: () => "Allow for this session",
  always: (workstation) => `Always allow on ${workstation}`,
};

// A focused button fires on Enter; on a button that approves or enrols, Enter does nothing.
export function ignoreEnter(event: KeyboardEvent) {
  if (event.key === "Enter") {
    event.preventDefault();
  }
}

export function ApprovalSheet({
  approval,
  session,
  answer,
}: {
  approval: ClientApproval;
  session: ClientSession | undefined;
  answer: (answer: ApprovalAnswer) => void;
}) {
  const [scope, setScope] = useState<ApprovalScope>("once");
  const sheet = useRef<HTMLElement>(null);
  useEffect(() => {
    sheet.current?.focus({ preventScroll: true });
  }, []);
  const reply = (decision: ApprovalAnswer["decision"]) =>
    answer({
      requestId: approval.requestId,
      commandHash: approval.commandHash,
      decision,
      scope,
    });
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      reply("deny");
    }
  };
  const idPrefix = `approval-${approval.requestId}`;
  const lines = approval.command.split("\n").length;
  const label = session?.label ? ` ${session.label}` : "";
  return (
    // Focusable, so Esc denies as soon as the sheet opens, from anywhere in it.
    <section
      ref={sheet}
      className="sheet"
      aria-labelledby={`${idPrefix}-title`}
      onKeyDown={onKeyDown}
      tabIndex={-1}
    >
      <div className="sheet-band">
        <Lock className="icon" aria-hidden="true" />
        <span>
          <b>pi-lot</b> · approval request · not session output
        </span>
      </div>
      <div className="sheet-body">
        <p className="reqline">
          <span>
            Request <span className="mono">{approval.requestId}</span>
          </span>
          <span>
            Hash <span className="mono">{approval.commandHash.slice(0, 8)}</span>
          </span>
          <span className="amber">
            <Clock className="icon-sm" aria-hidden="true" />
            Requested {shortTime(approval.requestedAt)}
          </span>
        </p>
        <h2 className="sheet-title" id={`${idPrefix}-title`}>
          <span className="mono">{approval.sessionId}</span>
          {label} on <span className="mono">{approval.workstation}</span> wants to run
        </h2>
        <figure className="cmd">
          <figcaption className="cmd-h">
            Exact command
            <span className="end num">
              {count(approval.command.length, "character")} · {count(lines, "line")}
            </span>
          </figcaption>
          <pre>{approval.command}</pre>
        </figure>
        <dl className="facts">
          <dt>Workstation</dt>
          <dd className="mono">{approval.workstation}</dd>
          <dt>Session</dt>
          <dd>
            <span className="mono">{approval.sessionId}</span>
            {label}
          </dd>
          <dt>Directory</dt>
          <dd className="mono">{approval.cwd}</dd>
          <dt>Tool</dt>
          <dd className="mono">{approval.tool}</dd>
          <dt>Rule</dt>
          <dd>
            {approval.rule.description}
            {approval.sensitive ? (
              <span className="sens">
                <TriangleExclamationPoint className="icon-sm" aria-hidden="true" />
                Sensitive · only Once is offered
              </span>
            ) : null}
          </dd>
        </dl>
        <fieldset>
          <legend>Allow</legend>
          <div className="opts">
            {(["once", "session", "always"] as const).map((option) => {
              const offered = approval.scopes.includes(option);
              return (
                <label key={option} className="opt">
                  <input
                    type="radio"
                    name={`${idPrefix}-scope`}
                    id={`${idPrefix}-${option}`}
                    value={option}
                    checked={scope === option}
                    disabled={!offered}
                    onChange={() => setScope(option)}
                  />
                  <span>{SCOPE_LABELS[option](approval.workstation)}</span>
                  {offered ? null : <span className="why">Not offered</span>}
                </label>
              );
            })}
          </div>
        </fieldset>
        <div className="decide">
          <button type="button" className="btn btn-danger btn-lg" onClick={() => reply("deny")}>
            Deny
          </button>
          <button
            type="button"
            className="btn btn-primary btn-lg"
            onKeyDown={ignoreEnter}
            onClick={() => reply("approve")}
          >
            {RUN_LABELS[scope](approval.workstation)}
          </button>
          <p className="hint">Enter never approves · Esc denies</p>
        </div>
      </div>
    </section>
  );
}

function Settled({
  requestId,
  resolved,
  next,
}: {
  requestId: string;
  resolved: ResolvedApproval | undefined;
  next: ClientApproval | undefined;
}) {
  return (
    <div className="settled">
      <p>
        Approval <span className="mono">{requestId}</span>{" "}
        {resolved ? `was ${OUTCOME_WORDS[resolved.outcome]}.` : "is no longer pending."}
      </p>
      {next ? (
        <a className="btn btn-secondary" href={href("approval", next.requestId)}>
          Next request
        </a>
      ) : (
        <p className="muted">Nothing else waits for you.</p>
      )}
    </div>
  );
}

function Earlier({ resolved }: { resolved: ResolvedApproval[] }) {
  if (resolved.length === 0) {
    return null;
  }
  return (
    <section className="sec" aria-labelledby="h-earlier">
      <SectionHead id="h-earlier" title="Earlier" count={resolved.length} />
      <ul className="rows record">
        {resolved.map(({ approval, outcome }) => (
          <li className="row" key={approval.requestId}>
            {outcome === "approved" ? (
              <Check className="icon c-ic green" aria-hidden="true" />
            ) : (
              <Ban className="icon c-ic muted" aria-hidden="true" />
            )}
            <span className="cell c-c">{approval.command}</span>
            <span className="cell c-m sub2">
              {OUTCOME_WORDS[outcome]} · <span className="mono">{approval.requestId}</span> ·{" "}
              {approval.workstation}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ApprovalView({
  id,
  approvals,
  resolved,
  sessions,
  answer,
}: {
  id: string | null;
  approvals: ClientApproval[];
  resolved: ResolvedApproval[];
  sessions: ClientSession[];
  answer: (answer: ApprovalAnswer) => void;
}) {
  const shown = id === null ? approvals[0] : approvals.find((a) => a.requestId === id);
  // The address names the request on screen, so a request that settles is never
  // replaced in place by the next one under the owner's cursor.
  useEffect(() => {
    if (id === null && shown) {
      location.replace(href("approval", shown.requestId));
    }
  }, [id, shown]);
  const position = shown ? approvals.indexOf(shown) + 1 : 0;
  const next = approvals.find((a) => a !== shown);
  const session = sessions.find((s) => s.sessionId === shown?.sessionId);

  let main: ReactNode;
  if (shown) {
    main = (
      <ApprovalSheet key={shown.requestId} approval={shown} session={session} answer={answer} />
    );
  } else if (id !== null) {
    main = (
      <Settled
        requestId={id}
        resolved={resolved.find((r) => r.approval.requestId === id)}
        next={approvals[0]}
      />
    );
  } else {
    main = <Empty>Nothing waits for your approval.</Empty>;
  }

  return (
    <section className="view v-approval" aria-labelledby="h-approvals">
      <div className="ap-bar">
        <a
          className="btn btn-ghost btn-icon"
          href={href("overview")}
          aria-label="Close, decide later"
        >
          <X className="icon" aria-hidden="true" />
        </a>
        <span className="ap-bar-title">Approval request</span>
        {shown ? (
          <span className="sub num">
            {position} of {approvals.length}
          </span>
        ) : null}
      </div>
      <div className="page">
        <div className="phead">
          <h1 id="h-approvals">Approvals</h1>
          <span className="sub num">{approvals.length} pending</span>
          {next && shown ? (
            <span className="end">
              <a className="link" href={href("approval", next.requestId)}>
                Next request
              </a>
            </span>
          ) : null}
        </div>
        <div className="ap-grid">
          <div className="ap-main">
            {main}
            <Earlier resolved={resolved} />
          </div>
          {shown ? (
            <section className="ap-out" aria-labelledby="h-out">
              <h2 id="h-out">
                Last result from <span className="mono">{shown.sessionId}</span>
              </h2>
              <span className="sub">Written by the session. Not part of the request.</span>
              <Untrusted>
                {session?.result ? (
                  <p className="frame-text">{session.result}</p>
                ) : (
                  <p className="frame-empty">This session has not reported a result yet.</p>
                )}
              </Untrusted>
            </section>
          ) : null}
        </div>
      </div>
    </section>
  );
}
