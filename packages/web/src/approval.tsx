import type { ApprovalAnswer, ApprovalScope, ClientApproval } from "@pi-lot/protocol";
import { type KeyboardEvent, useState } from "react";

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

function shortTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function ApprovalSheet({
  approval,
  answer,
}: {
  approval: ClientApproval;
  answer: (answer: ApprovalAnswer) => void;
}) {
  const [scope, setScope] = useState<ApprovalScope>("once");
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
  return (
    // biome-ignore lint/a11y/noNoninteractiveElementInteractions: Esc denies from anywhere in the sheet
    <section className="approval" aria-labelledby={`${idPrefix}-title`} onKeyDown={onKeyDown}>
      <header className="approval-header">
        <strong>pi-lot</strong>
        <span>approval request · not session output</span>
      </header>
      <div className="approval-body">
        <p className="approval-meta">
          <span>
            Request <code>{approval.requestId}</code>
          </span>
          <span>
            Hash <code>{approval.commandHash.slice(0, 8)}</code>
          </span>
          <span>Requested {shortTime(approval.requestedAt)}</span>
        </p>
        <h2 id={`${idPrefix}-title`}>
          <code>{approval.sessionId}</code> on <code>{approval.workstation}</code> wants to run
        </h2>
        <figure className="command">
          <figcaption>Exact command</figcaption>
          <pre>{approval.command}</pre>
        </figure>
        <dl className="facts">
          <dt>Workstation</dt>
          <dd>
            <code>{approval.workstation}</code>
          </dd>
          <dt>Session</dt>
          <dd>
            <code>{approval.sessionId}</code>
          </dd>
          <dt>Directory</dt>
          <dd>
            <code>{approval.cwd}</code>
          </dd>
          <dt>Rule</dt>
          <dd>
            {approval.rule.description}
            {approval.sensitive ? (
              <span className="sensitive">Sensitive · only Once is offered</span>
            ) : null}
          </dd>
        </dl>
        <fieldset className="scopes">
          <legend>Allow</legend>
          {(["once", "session", "always"] as const).map((option) => {
            const offered = approval.scopes.includes(option);
            return (
              <label key={option} className={offered ? "scope" : "scope scope-off"}>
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
                {offered ? null : <span className="scope-note">Not offered</span>}
              </label>
            );
          })}
        </fieldset>
        <div className="approval-actions">
          <button type="button" className="button-deny" onClick={() => reply("deny")}>
            Deny
          </button>
          <button type="button" className="button-primary" onClick={() => reply("approve")}>
            {RUN_LABELS[scope](approval.workstation)}
          </button>
        </div>
        <p className="approval-hint">Enter never approves · Esc denies</p>
      </div>
    </section>
  );
}
