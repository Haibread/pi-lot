import type {
  ClientApproval,
  ClientBudget,
  ClientPolicyChange,
  ClientSession,
  ClientWaiting,
  ClientWorkstation,
  Proposal,
} from "@pi-lot/protocol";
import { ArrowLeft, ChevronRight, FileText } from "lucide-react";
import { useState } from "react";
import {
  count,
  enrolled,
  firstLine,
  isActive,
  money,
  NEEDS_APPROVAL,
  overBudget,
  pendingEnrolments,
  quietHoursWords,
  sessionStatus,
  sessionTitle,
  shortDate,
  spend,
  spentToday,
  waitingStatus,
  waitingTitle,
  workstationStatus,
} from "./model.ts";
import { policyMeta, policyTitle } from "./policy.tsx";
import { proposalMeta } from "./proposal.tsx";
import { href } from "./route.ts";
import { ContextMeter, Elapsed, Empty, SectionHead, StatusGlyph } from "./ui.tsx";

export function NeedsYou({
  approvals,
  workstations,
  policies,
  proposals,
}: {
  approvals: ClientApproval[];
  workstations: ClientWorkstation[];
  policies: ClientPolicyChange[];
  proposals: Proposal[];
}) {
  const pending = pendingEnrolments(workstations);
  const total = approvals.length + pending.length + policies.length + proposals.length;
  return (
    <section className="sec" aria-labelledby="h-needs">
      <SectionHead id="h-needs" title="Needs you" count={total} />
      {total === 0 ? (
        <Empty>Nothing needs you.</Empty>
      ) : (
        <div className="rows needs">
          {approvals.map((approval) => (
            <a className="row" key={approval.requestId} href={href("approval", approval.requestId)}>
              <StatusGlyph status={NEEDS_APPROVAL} className="c-g" />
              <span className="cell c-t">Approve: {approval.rule.description}</span>
              <span className="cell c-s">
                {approval.sessionId} · {approval.workstation}
              </span>
              <span className="btn btn-primary act">Review</span>
              <ChevronRight className="icon chev" aria-hidden="true" />
            </a>
          ))}
          {policies.map((change) => (
            <a className="row" key={change.workstation} href={href("policy", change.workstation)}>
              <StatusGlyph status={NEEDS_APPROVAL} className="c-g" />
              <span className="cell c-t">{policyTitle(change)}</span>
              <span className="cell c-s">{policyMeta(change)}</span>
              <span className="btn btn-primary act">Review</span>
              <ChevronRight className="icon chev" aria-hidden="true" />
            </a>
          ))}
          {proposals.map((proposal) => (
            <a className="row" key={proposal.id} href={href("proposal", proposal.id)}>
              <StatusGlyph status={NEEDS_APPROVAL} className="c-g" />
              <span className="cell c-t">{proposal.summary}</span>
              <span className="cell c-s">{proposalMeta(proposal)}</span>
              <span className="btn btn-primary act">Review</span>
              <ChevronRight className="icon chev" aria-hidden="true" />
            </a>
          ))}
          {pending.map((workstation) => (
            <a className="row" key={workstation.publicKey} href={href("enrol", workstation.code)}>
              <StatusGlyph status={workstationStatus(workstation)} className="c-g" />
              <span className="cell c-t">Enrol {workstation.name}</span>
              <span className="cell c-s">
                code {workstation.code}
                {workstation.piVersion ? ` · Pi ${workstation.piVersion}` : ""}
              </span>
              <span className="btn btn-secondary act">Compare code</span>
              <ChevronRight className="icon chev" aria-hidden="true" />
            </a>
          ))}
        </div>
      )}
    </section>
  );
}

function preview(session: ClientSession, approvals: ClientApproval[]): string {
  const approval = approvals.find((a) => a.sessionId === session.sessionId);
  if (approval) {
    return `${approval.tool} ${firstLine(approval.command)}`;
  }
  return session.result ? firstLine(session.result) : session.cwd;
}

function ActiveSessions({
  sessions,
  approvals,
}: {
  sessions: ClientSession[];
  approvals: ClientApproval[];
}) {
  const active = sessions.filter(isActive);
  return (
    <section className="sec" aria-labelledby="h-act">
      <SectionHead
        id="h-act"
        title="Active sessions"
        count={active.length}
        end={
          <a className="link" href={href("workstations")}>
            All sessions
          </a>
        }
      />
      {active.length === 0 ? (
        <Empty>No session is active. Ask the hub in Chat to start one.</Empty>
      ) : (
        <div className="rows ovs">
          <div className="row row-head" aria-hidden="true">
            <span />
            <span className="c-nm">Session</span>
            <span className="c-ws">Workstation</span>
            <span className="c-br">Directory</span>
            <span className="c-el r">Elapsed</span>
            <span className="c-cx">Context</span>
            <span className="c-co r">Cost</span>
          </div>
          {active.map((session) => {
            const status = sessionStatus(session, approvals);
            const line = preview(session, approvals);
            return (
              <a className="row" key={session.sessionId} href={href("live", session.sessionId)}>
                <StatusGlyph status={status} className="c-g" />
                <span className="cell c-nm name">
                  <span>{sessionTitle(session)}</span>
                  <span className="id">{session.sessionId}</span>
                </span>
                <span className="cell c-ws">{session.workstation}</span>
                <span className="cell c-br" title={session.cwd}>
                  {session.cwd}
                </span>
                <span className="cell c-el r mono">
                  <Elapsed turn={session.turn} running={session.status === "running"} />
                </span>
                <span className="cell c-cx mono">
                  <ContextMeter context={session.context} />
                </span>
                <span className="cell c-co r mono">{money(session.cost)}</span>
                <span className="cell c-mt sub2">
                  {session.workstation} · {session.cwd}
                </span>
                <span className="cell c-pv prev" title={line}>
                  <span className={status.tone ? `w ${status.tone}` : "w"}>{status.word}</span>
                  {session.turn?.from === "terminal" ? " · from the terminal" : ""} ·{" "}
                  <code>{line}</code>
                </span>
                <ChevronRight className="icon chev" aria-hidden="true" />
              </a>
            );
          })}
        </div>
      )}
    </section>
  );
}

// Shown only while a request waits: the hub starts each one by itself when its workstation is back.
function WaitingSection({
  waiting,
  cancel,
}: {
  waiting: ClientWaiting[];
  cancel: (id: string) => void;
}) {
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set());
  if (waiting.length === 0) {
    return null;
  }
  return (
    <section className="sec" aria-labelledby="h-wait">
      <SectionHead id="h-wait" title="Waiting for a workstation" count={waiting.length} />
      <div className="rows wts">
        {waiting.map((request) => {
          const title = waitingTitle(request);
          const sent = cancelling.has(request.id);
          const where = request.project === null ? request.cwd : `project ${request.project}`;
          const until = shortDate(new Date(request.expiresAt).toISOString());
          return (
            <div className="row" key={request.id}>
              <StatusGlyph status={waitingStatus(request)} className="c-g" />
              <span className="cell c-t name">
                <span>{title}</span>
                <span className="id">{request.id}</span>
              </span>
              <span className="cell c-s" title={request.held ?? undefined}>
                {request.held === null
                  ? `${request.workstations.join(" or ")} · ${where} · until ${until}`
                  : `Held: ${request.held}`}
              </span>
              <span className="cell c-ac">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={sent}
                  aria-label={`Cancel ${title}, waiting for ${request.workstations.join(" or ")}`}
                  onClick={() => {
                    setCancelling(new Set(cancelling).add(request.id));
                    cancel(request.id);
                  }}
                >
                  {sent ? "Cancelling…" : "Cancel"}
                </button>
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function OverviewView({
  approvals,
  workstations,
  policies,
  proposals,
  sessions,
  budget,
  replies,
  waiting,
  cancelWaiting,
}: {
  approvals: ClientApproval[];
  workstations: ClientWorkstation[];
  policies: ClientPolicyChange[];
  proposals: Proposal[];
  sessions: ClientSession[];
  budget: ClientBudget | null;
  replies: string[];
  waiting: ClientWaiting[];
  cancelWaiting: (id: string) => void;
}) {
  const machines = enrolled(workstations);
  const online = machines.filter((w) => w.online).length;
  const largest = [...sessions].sort((a, b) => b.cost - a.cost)[0];
  return (
    <section className="view" aria-labelledby="h-ov">
      <div className="page">
        <div className="phead">
          <h1 id="h-ov">Overview</h1>
        </div>
        <NeedsYou
          approvals={approvals}
          workstations={workstations}
          policies={policies}
          proposals={proposals}
        />
        <ActiveSessions sessions={sessions} approvals={approvals} />
        <WaitingSection waiting={waiting} cancel={cancelWaiting} />
        <div className="summary">
          <section aria-labelledby="h-mach">
            <SectionHead
              id="h-mach"
              title="Machines"
              count={`${online} of ${machines.length} online`}
              end={
                <a className="link" href={href("workstations")}>
                  All
                </a>
              }
            />
            {machines.length === 0 ? (
              <Empty>No workstation is enrolled.</Empty>
            ) : (
              <div className="rows mini">
                {machines.map((w) => {
                  const on = sessions.filter((s) => s.workstation === w.name && isActive(s));
                  return (
                    <a className="row" key={w.publicKey} href={href("workstations")}>
                      <StatusGlyph status={workstationStatus(w)} />
                      <span className={w.online ? "cell mono" : "cell mono faint"}>{w.name}</span>
                      <span className="cell sub2">
                        {w.online ? count(on.length, "session") : "Offline"}
                      </span>
                      <span className="cell r mono">
                        {money(spend(sessions.filter((s) => s.workstation === w.name)))}
                      </span>
                    </a>
                  );
                })}
              </div>
            )}
          </section>
          <section aria-labelledby="h-spend">
            <SectionHead id="h-spend" title="Spend" />
            <div className="spend-big">
              <span className={overBudget(budget) ? "v red" : "v"}>
                {money(spentToday(budget, sessions))}
              </span>
              <span className="sub2 num">
                {budget ? "today" : `across ${count(sessions.length, "session")}`}
              </span>
            </div>
            <div className="rows kv">
              <div className="row">
                <span className="muted">Daily budget</span>
                <span className="num">{budget?.daily == null ? "None" : money(budget.daily)}</span>
              </div>
              <div className="row">
                <span className="muted">Quiet hours</span>
                <span className="num">{quietHoursWords(budget)}</span>
              </div>
              <div className="row">
                <span className="muted">Largest session</span>
                <span>
                  {largest ? (
                    <>
                      <span className="mono">{largest.sessionId}</span>{" "}
                      <span className="mono">{money(largest.cost)}</span>
                    </>
                  ) : (
                    "—"
                  )}
                </span>
              </div>
              <div className="row">
                <span className="muted">Waiting for you</span>
                <span className="num">{count(approvals.length, "approval")}</span>
              </div>
            </div>
          </section>
          <section aria-labelledby="h-rep">
            <SectionHead id="h-rep" title="Hub replies" count={replies.length} />
            {replies.length === 0 ? (
              <Empty>The hub has not replied in this window yet.</Empty>
            ) : (
              <div className="rows replies">
                {replies
                  .map((text, index) => ({ text, index }))
                  .reverse()
                  .slice(0, 5)
                  .map(({ text, index }) => (
                    <a className="row" key={index} href={href("reply", index + 1)}>
                      <FileText className="icon c-ic" aria-hidden="true" />
                      <span className="cell c-t">{firstLine(text)}</span>
                      <span className="cell c-s sub2 num">
                        Reply {index + 1} · {count(text.split(/\s+/).length, "word")}
                      </span>
                      <ChevronRight className="icon chev" aria-hidden="true" />
                    </a>
                  ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </section>
  );
}

export function ReplyView({ replies, id }: { replies: string[]; id: string | null }) {
  const index = id === null ? replies.length : Number(id);
  const text = replies[index - 1];
  return (
    <section className="view" aria-labelledby="h-reply">
      <div className="page">
        <nav className="crumb" aria-label="Breadcrumb">
          <a href={href("overview")}>Overview</a>
          <ChevronRight className="icon-sm" aria-hidden="true" />
          <span>Hub reply</span>
        </nav>
        <div className="phead phead-back">
          <a className="back" href={href("overview")}>
            <ArrowLeft className="icon" aria-hidden="true" />
            Overview
          </a>
        </div>
        <article className="doc">
          <h1 id="h-reply">Hub reply {text === undefined ? "" : index}</h1>
          {text === undefined ? (
            <Empty>
              This reply is not in this window. Replies are kept until the page reloads.
            </Empty>
          ) : (
            <p className="doc-text">{text}</p>
          )}
        </article>
      </div>
    </section>
  );
}
