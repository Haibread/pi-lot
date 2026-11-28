import type { ClientWorkstation } from "@pi-lot/protocol";
import { useState } from "react";

export type Decide = (publicKey: string, decision: "approve" | "reject" | "revoke") => void;

export function EnrolmentSheet({
  workstation,
  decide,
}: {
  workstation: ClientWorkstation;
  decide: Decide;
}) {
  const idPrefix = `enrol-${workstation.code}`;
  return (
    <section className="approval" aria-labelledby={`${idPrefix}-title`}>
      <header className="approval-header">
        <strong>pi-lot</strong>
        <span>workstation enrolment · not session output</span>
      </header>
      <div className="approval-body">
        <h2 id={`${idPrefix}-title`}>
          <code>{workstation.name}</code> asks to join as a workstation
        </h2>
        <figure className="command">
          <figcaption>Code</figcaption>
          <pre>{workstation.code}</pre>
        </figure>
        <p className="approval-meta">
          Approve only if the worker on that machine logs this same code.
        </p>
        <fieldset className="scopes">
          <legend>Role</legend>
          <label className="scope">
            <input type="radio" name={`${idPrefix}-role`} id={`${idPrefix}-dev`} checked readOnly />
            <span>Dev</span>
          </label>
          <label className="scope scope-off">
            <input type="radio" name={`${idPrefix}-role`} id={`${idPrefix}-deploy`} disabled />
            <span>Deploy</span>
            <span className="scope-note">Needs signed approvals</span>
          </label>
        </fieldset>
        <div className="approval-actions">
          <button
            type="button"
            className="button-deny"
            onClick={() => decide(workstation.publicKey, "reject")}
          >
            Reject
          </button>
          <button
            type="button"
            className="button-primary"
            onClick={() => decide(workstation.publicKey, "approve")}
          >
            Approve {workstation.name} as Dev
          </button>
        </div>
      </div>
    </section>
  );
}

function Row({ workstation, decide }: { workstation: ClientWorkstation; decide: Decide }) {
  const [confirming, setConfirming] = useState(false);
  return (
    <li className="machine">
      <span className={workstation.online ? "dot dot-online" : "dot"} aria-hidden="true" />
      <code className="machine-name">{workstation.name}</code>
      <span className="machine-state">{workstation.online ? "Online" : "Offline"}</span>
      <span className="machine-code">{workstation.code}</span>
      {confirming ? (
        <span className="machine-actions">
          <button type="button" className="button-ghost" onClick={() => setConfirming(false)}>
            Keep
          </button>
          <button
            type="button"
            className="button-deny"
            onClick={() => decide(workstation.publicKey, "revoke")}
          >
            Revoke {workstation.name}
          </button>
        </span>
      ) : (
        <span className="machine-actions">
          <button type="button" className="button-ghost" onClick={() => setConfirming(true)}>
            Revoke…
          </button>
        </span>
      )}
    </li>
  );
}

export function Machines({
  workstations,
  decide,
}: {
  workstations: ClientWorkstation[];
  decide: Decide;
}) {
  const enrolled = workstations.filter((w) => w.status === "approved");
  const online = enrolled.filter((w) => w.online).length;
  return (
    <details className="machines">
      <summary>
        Workstations · {online} of {enrolled.length} online
      </summary>
      {enrolled.length === 0 ? (
        <p className="status">No workstation is enrolled. Start a worker to enrol one.</p>
      ) : (
        <ul>
          {enrolled.map((workstation) => (
            <Row key={workstation.publicKey} workstation={workstation} decide={decide} />
          ))}
        </ul>
      )}
    </details>
  );
}
