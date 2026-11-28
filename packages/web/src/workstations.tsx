import type {
  ApprovalGrant,
  ClientApproval,
  ClientSession,
  ClientWorkstation,
} from "@pi-lot/protocol";
import { ArrowLeft, ChevronRight, Lock } from "lucide-react";
import { Fragment, useState } from "react";
import { ignoreEnter } from "./approval.tsx";
import {
  count,
  enrolled,
  type GrantRow,
  grantKey,
  grantRows,
  grantScope,
  money,
  pendingEnrolments,
  sessionStatus,
  sessionTitle,
  shortDate,
  spend,
  workstationStatus,
} from "./model.ts";
import { PasskeysSection } from "./passkeys.tsx";
import { href } from "./route.ts";
import { TerminalsSection } from "./terminals.tsx";
import { Empty, SectionHead, StatusGlyph, Word } from "./ui.tsx";

export type Decide = (publicKey: string, decision: "approve" | "reject" | "revoke") => void;
export type RevokeGrant = (publicKey: string, grant: ApprovalGrant) => void;

function PiVersion({ workstation }: { workstation: ClientWorkstation }) {
  return (
    <span className={workstation.piMismatch ? "cell c-pi amber" : "cell c-pi"}>
      {workstation.piVersion ?? "—"}
      {workstation.piMismatch ? " ≠ hub" : ""}
    </span>
  );
}

function queueText(workstation: ClientWorkstation): string {
  const size = (n: number | null) => (n === null ? "—" : String(n));
  return `${size(workstation.outbound)} out · ${size(workstation.inbound)} in`;
}

function RevokeConfirm({
  workstation,
  sessions,
  onCancel,
  decide,
}: {
  workstation: ClientWorkstation;
  sessions: number;
  onCancel: () => void;
  decide: Decide;
}) {
  return (
    <div className="confirm-row">
      <p>
        Revoke {workstation.name}? It is disconnected
        {sessions > 0 ? `, with its ${count(sessions, "active session")},` : ""} and must enrol
        again.
      </p>
      <button type="button" className="btn btn-secondary" onClick={onCancel}>
        Keep
      </button>
      <button
        type="button"
        className="btn btn-danger"
        onClick={() => decide(workstation.publicKey, "revoke")}
      >
        Revoke {workstation.name}
      </button>
    </div>
  );
}

function activeOn(sessions: ClientSession[], name: string): ClientSession[] {
  return sessions.filter((s) => s.workstation === name && s.status !== "exited");
}

function WorkstationRows({
  workstations,
  sessions,
  decide,
}: {
  workstations: ClientWorkstation[];
  sessions: ClientSession[];
  decide: Decide;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  return workstations.map((workstation) => {
    const status = workstationStatus(workstation);
    const on = activeOn(sessions, workstation.name);
    const spent = money(spend(sessions.filter((s) => s.workstation === workstation.name)));
    if (workstation.status === "pending") {
      return (
        <a className="row" key={workstation.publicKey} href={href("enrol", workstation.code)}>
          <StatusGlyph status={status} className="c-g" />
          <span className="cell c-nm">{workstation.name}</span>
          <span className="cell c-st amber">{status.word}</span>
          <span className="cell c-ro muted">—</span>
          <PiVersion workstation={workstation} />
          <span className="cell c-qu muted">—</span>
          <span className="cell c-se r muted">—</span>
          <span className="cell c-sp r muted">—</span>
          <span className="cell c-ac">
            <span className="btn btn-secondary">Review</span>
          </span>
          <span className="cell c-mt sub2">
            <span className="amber">{status.word}</span> · code{" "}
            <span className="mono">{workstation.code}</span>
          </span>
        </a>
      );
    }
    return (
      <Fragment key={workstation.publicKey}>
        <div className={workstation.online ? "row" : "row off"}>
          <StatusGlyph status={status} className="c-g" />
          <span className="cell c-nm">{workstation.name}</span>
          <span className="cell c-st">{status.word}</span>
          <span className="cell c-ro">Dev</span>
          <PiVersion workstation={workstation} />
          <span className="cell c-qu">{queueText(workstation)}</span>
          <span className="cell c-se r">{on.length}</span>
          <span className="cell c-sp r">{spent}</span>
          <span className="cell c-ac">
            <button
              type="button"
              className="btn btn-secondary"
              aria-expanded={confirming === workstation.publicKey}
              onClick={() =>
                setConfirming(confirming === workstation.publicKey ? null : workstation.publicKey)
              }
            >
              Revoke…
            </button>
          </span>
          <span className="cell c-mt sub2">
            {status.word} · Dev{workstation.piVersion ? ` · Pi ${workstation.piVersion}` : ""} ·{" "}
            {count(on.length, "session")} · queue {queueText(workstation)}
          </span>
        </div>
        {confirming === workstation.publicKey ? (
          <RevokeConfirm
            workstation={workstation}
            sessions={on.length}
            onCancel={() => setConfirming(null)}
            decide={decide}
          />
        ) : null}
      </Fragment>
    );
  });
}

// Revoking only hardens, so it takes one click; the row goes once the workstation confirms.
function GrantRows({ rows, revoke }: { rows: GrantRow[]; revoke: RevokeGrant }) {
  const [revoking, setRevoking] = useState<ReadonlySet<string>>(new Set());
  return rows.map((row) => {
    const { workstation, grant } = row;
    const key = grantKey(row);
    const sent = revoking.has(key);
    const scope = grantScope(grant);
    const granted = shortDate(grant.grantedAt);
    return (
      <div className={workstation.online ? "row" : "row off"} key={key}>
        <span className="cell c-ws">{workstation.name}</span>
        <span className="cell c-nm name">
          <span>{grant.rule.description}</span>
          <span className="id">{grant.rule.id}</span>
        </span>
        <span className="cell c-sc">{scope}</span>
        <span className="cell c-at">{granted}</span>
        <span className="cell c-ac">
          <button
            type="button"
            className="btn btn-secondary"
            disabled={sent}
            aria-label={`Revoke ${grant.rule.description} on ${workstation.name}, ${scope}`}
            onClick={() => {
              setRevoking(new Set(revoking).add(key));
              revoke(workstation.publicKey, grant);
            }}
          >
            {sent ? "Revoking…" : "Revoke"}
          </button>
        </span>
        <span className="cell c-mt sub2">
          <span className="mono">{workstation.name}</span> · {scope} · {granted}
        </span>
      </div>
    );
  });
}

export function SessionRows({
  sessions,
  approvals,
}: {
  sessions: ClientSession[];
  approvals: ClientApproval[];
}) {
  return sessions.map((session) => {
    const status = sessionStatus(session, approvals);
    return (
      <a className="row" key={session.sessionId} href={href("live", session.sessionId)}>
        <StatusGlyph status={status} className="c-g" />
        <span className="cell c-st">
          <Word status={status} />
        </span>
        <span className="cell c-nm name">
          <span>{sessionTitle(session)}</span>
          <span className="id">{session.sessionId}</span>
        </span>
        <span className="cell c-ws">{session.workstation}</span>
        <span className="cell c-br" title={session.cwd}>
          {session.cwd}
        </span>
        <span className="cell c-co r">{money(session.cost)}</span>
        <span className="cell c-mt sub2">
          <Word status={status} /> · {session.workstation} ·{" "}
          <span className="mono">{session.cwd}</span>
        </span>
      </a>
    );
  });
}

export function MachinesView({
  workstations,
  sessions,
  approvals,
  decide,
  revoke,
}: {
  workstations: ClientWorkstation[];
  sessions: ClientSession[];
  approvals: ClientApproval[];
  decide: Decide;
  revoke: RevokeGrant;
}) {
  const grants = grantRows(workstations);
  const known = [...enrolled(workstations), ...pendingEnrolments(workstations)];
  const online = enrolled(workstations).filter((w) => w.online).length;
  const pending = pendingEnrolments(workstations).length;
  return (
    <section className="view" aria-labelledby="h-ws">
      <div className="page">
        <div className="phead">
          <h1 id="h-ws">Machines</h1>
          <span className="sub num">
            {online} of {enrolled(workstations).length} online
            {pending > 0 ? ` · ${pending} pending` : ""}
          </span>
        </div>
        <section className="sec" aria-labelledby="h-wst">
          <SectionHead id="h-wst" title="Workstations" count={known.length} />
          {known.length === 0 ? (
            <Empty>No workstation is enrolled. Start a worker to enrol one.</Empty>
          ) : (
            <div className="rows tws">
              <div className="row row-head" aria-hidden="true">
                <span />
                <span>Name</span>
                <span className="c-st">State</span>
                <span className="c-ro">Role</span>
                <span className="c-pi">Pi</span>
                <span className="c-qu">Queues</span>
                <span className="c-se r">Sessions</span>
                <span className="c-sp r">Spend</span>
                <span className="c-ac" />
              </div>
              <WorkstationRows workstations={known} sessions={sessions} decide={decide} />
            </div>
          )}
        </section>
        <section className="sec" aria-labelledby="h-wgr">
          <SectionHead id="h-wgr" title="Grants" count={grants.length} />
          {grants.length === 0 ? (
            <Empty>No rule is allowed without asking.</Empty>
          ) : (
            <div className="rows tgr">
              <div className="row row-head" aria-hidden="true">
                <span className="c-ws">Workstation</span>
                <span>Rule</span>
                <span className="c-sc">Scope</span>
                <span className="c-at">Granted</span>
                <span className="c-ac" />
              </div>
              <GrantRows rows={grants} revoke={revoke} />
            </div>
          )}
        </section>
        <PasskeysSection />
        <TerminalsSection />
        <section className="sec" aria-labelledby="h-wss">
          <SectionHead id="h-wss" title="Sessions" count={sessions.length} />
          {sessions.length === 0 ? (
            <Empty>No session has run yet. Ask the hub in Chat to start one.</Empty>
          ) : (
            <div className="rows tse">
              <div className="row row-head" aria-hidden="true">
                <span />
                <span className="c-st">Status</span>
                <span>Session</span>
                <span className="c-ws">Workstation</span>
                <span className="c-br">Directory</span>
                <span className="c-co r">Cost</span>
              </div>
              <SessionRows sessions={sessions} approvals={approvals} />
            </div>
          )}
        </section>
      </div>
    </section>
  );
}

function EnrolmentSheet({
  workstation,
  decide,
}: {
  workstation: ClientWorkstation;
  decide: Decide;
}) {
  const idPrefix = `enrol-${workstation.code}`;
  return (
    <section className="sheet" aria-labelledby={`${idPrefix}-title`}>
      <div className="sheet-band">
        <Lock className="icon" aria-hidden="true" />
        <span>
          <b>pi-lot</b> · workstation enrolment · not session output
        </span>
      </div>
      <div className="sheet-body">
        <p className="reqline">
          <span>
            Machine <span className="mono">{workstation.name}</span>
          </span>
          {workstation.piVersion ? (
            <span>
              Pi <span className="mono">{workstation.piVersion}</span>
            </span>
          ) : null}
        </p>
        <h2 className="sheet-title" id={`${idPrefix}-title`}>
          <span className="mono">{workstation.name}</span> asks to join as a workstation
        </h2>
        <div>
          <div className="label">Code</div>
          <span className="code-box">{workstation.code}</span>
          <p className="sub2 code-note">
            Approve only if the worker on that machine logs this same code.
          </p>
        </div>
        <fieldset>
          <legend>Role</legend>
          <div className="opts">
            <label className="opt">
              <input
                type="radio"
                name={`${idPrefix}-role`}
                id={`${idPrefix}-dev`}
                checked
                readOnly
              />
              <span>
                Dev<span className="why">Runs Pi sessions in worktrees</span>
              </span>
            </label>
            <label className="opt">
              <input type="radio" name={`${idPrefix}-role`} id={`${idPrefix}-deploy`} disabled />
              <span>
                Deploy<span className="why">Needs signed approvals</span>
              </span>
              <span className="why">Not offered</span>
            </label>
          </div>
        </fieldset>
        <div className="decide">
          <button
            type="button"
            className="btn btn-danger btn-lg"
            onClick={() => decide(workstation.publicKey, "reject")}
          >
            Reject
          </button>
          <button
            type="button"
            className="btn btn-primary btn-lg"
            onKeyDown={ignoreEnter}
            onClick={() => decide(workstation.publicKey, "approve")}
          >
            Approve {workstation.name} as Dev
          </button>
          <p className="hint">Enter never approves</p>
        </div>
      </div>
    </section>
  );
}

function settledEnrolment(code: string | null, workstations: ClientWorkstation[]): string {
  if (code === null) {
    return "No workstation waits to enrol.";
  }
  const decided = workstations.find((w) => w.code === code);
  return decided?.status === "approved"
    ? `${decided.name} is enrolled.`
    : `The request with code ${code} is no longer pending.`;
}

export function EnrolView({
  code,
  workstations,
  sessions,
  decide,
}: {
  code: string | null;
  workstations: ClientWorkstation[];
  sessions: ClientSession[];
  decide: Decide;
}) {
  const pending = pendingEnrolments(workstations);
  const shown = code === null ? pending[0] : pending.find((w) => w.code === code);
  const others = enrolled(workstations);
  const title = shown ? `Enrol ${shown.name}` : "Enrolment";
  return (
    <section className="view" aria-label={title}>
      <div className="page">
        <nav className="crumb" aria-label="Breadcrumb">
          <a href={href("workstations")}>Machines</a>
          <ChevronRight className="icon-sm" aria-hidden="true" />
          <span>{title}</span>
        </nav>
        <div className="phead phead-back">
          <a className="back" href={href("workstations")}>
            <ArrowLeft className="icon" aria-hidden="true" />
            Machines
          </a>
        </div>
        <div className="enrol-grid">
          <div>
            {shown ? (
              <EnrolmentSheet key={shown.publicKey} workstation={shown} decide={decide} />
            ) : (
              <Empty>{settledEnrolment(code, workstations)}</Empty>
            )}
            {pending.length > 1 ? (
              <ul className="rows enl others">
                {pending
                  .filter((w) => w !== shown)
                  .map((w) => (
                    <li key={w.publicKey}>
                      <a className="row" href={href("enrol", w.code)}>
                        <StatusGlyph status={workstationStatus(w)} className="c-g" />
                        <span className="cell c-nm">{w.name}</span>
                        <span className="cell c-mt sub2">
                          Also waiting · code <span className="mono">{w.code}</span>
                        </span>
                      </a>
                    </li>
                  ))}
              </ul>
            ) : null}
          </div>
          <section aria-labelledby="h-enl">
            <SectionHead id="h-enl" title="Enrolled" count={others.length} />
            {others.length === 0 ? (
              <Empty>No workstation is enrolled yet.</Empty>
            ) : (
              <div className="rows enl">
                {others.map((w) => (
                  <div className={w.online ? "row" : "row off"} key={w.publicKey}>
                    <StatusGlyph status={workstationStatus(w)} className="c-g" />
                    <span className="cell c-nm">{w.name}</span>
                    <span className="cell c-mt sub2">
                      {workstationStatus(w).word} ·{" "}
                      {count(activeOn(sessions, w.name).length, "session")}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </section>
  );
}
