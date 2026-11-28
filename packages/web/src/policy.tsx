import type { ClientPolicyChange, PolicyChange } from "@pi-lot/protocol";
import { Lock, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { ignoreEnter } from "./approval.tsx";
import { count } from "./model.ts";
import { href } from "./route.ts";
import { Empty } from "./ui.tsx";

export type ApprovePolicy = (change: ClientPolicyChange) => Promise<string | null>;

export function policyTitle(change: ClientPolicyChange): string {
  return `Loosen the policy of ${change.workstation}`;
}

export function policyMeta(change: ClientPolicyChange): string {
  const from = change.version === null ? "policy.yaml" : `policy.yaml at ${change.version}`;
  return `${from} · ${count(change.loosens.length, "change")} loosen`;
}

function Changes({
  label,
  changes,
  mark,
}: {
  label: string;
  changes: PolicyChange[];
  mark: "+" | "−";
}) {
  if (changes.length === 0) {
    return null;
  }
  return (
    <div>
      <div className="label">{label}</div>
      <ul className="rows kv">
        {changes.map((change) => (
          <li className="row" key={`${change.directory}\n${change.text}`}>
            <span className="cell">
              <b className={mark === "+" ? "add" : "del"} aria-hidden="true">
                {mark}
              </b>{" "}
              {change.text}
            </span>
            <span className={change.directory === null ? "cell sub2" : "cell sub2 mono"}>
              {change.directory ?? "every directory"}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function PolicySheet({ change, approve }: { change: ClientPolicyChange; approve: ApprovePolicy }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sheet = useRef<HTMLElement>(null);
  useEffect(() => {
    sheet.current?.focus({ preventScroll: true });
  }, []);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      location.assign(href("overview"));
    }
  };
  const onApprove = async () => {
    setBusy(true);
    setError(null);
    setError(await approve(change));
    setBusy(false);
  };
  const idPrefix = `policy-${change.workstation}`;
  return (
    // Focusable, so Esc closes it as soon as it opens; closing decides later.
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
          <b>pi-lot</b> · policy change · not session output
        </span>
      </div>
      <div className="sheet-body">
        <p className="reqline">
          <span>
            Machine <span className="mono">{change.workstation}</span>
          </span>
          <span>
            {change.version === null ? (
              "policy.yaml, not committed"
            ) : (
              <>
                policy.yaml at <span className="mono">{change.version}</span>
              </>
            )}
          </span>
          <span>
            <span className="mono">{change.from.slice(0, 8)}</span> →{" "}
            <span className="mono">{change.to.slice(0, 8)}</span>
          </span>
        </p>
        <h2 className="sheet-title" id={`${idPrefix}-title`}>
          policy.yaml loosens the policy of <span className="mono">{change.workstation}</span>
        </h2>
        <Changes label="Waits for you · loosens" changes={change.loosens} mark="−" />
        <Changes label="Already applied · hardens" changes={change.hardened} mark="+" />
        <div className="decide">
          <button
            type="button"
            className="btn btn-primary btn-lg"
            disabled={busy}
            onKeyDown={ignoreEnter}
            onClick={onApprove}
          >
            {policyTitle(change)}
          </button>
          <p className="hint">
            Enter never applies · asks for your passkey · until you apply it, {change.workstation}{" "}
            keeps its current policy · edit policy.yaml to drop the change
          </p>
          {error ? (
            <p className="red" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </div>
    </section>
  );
}

export function PolicyView({
  workstation,
  changes,
  approve,
}: {
  workstation: string | null;
  changes: ClientPolicyChange[];
  approve: ApprovePolicy;
}) {
  const shown = changes.find((c) => c.workstation === workstation) ?? null;
  return (
    <section className="view v-approval" aria-labelledby="h-policy">
      <div className="ap-bar">
        <a
          className="btn btn-ghost btn-icon"
          href={href("overview")}
          aria-label="Close, decide later"
        >
          <X className="icon" aria-hidden="true" />
        </a>
        <span className="ap-bar-title">Policy change</span>
      </div>
      <div className="page">
        <div className="phead">
          <h1 id="h-policy">Policy change</h1>
          <span className="sub num">{changes.length} pending</span>
        </div>
        <div className="ap-grid">
          <div className="ap-main">
            {shown ? (
              <PolicySheet
                key={`${shown.workstation}-${shown.from}-${shown.to}`}
                change={shown}
                approve={approve}
              />
            ) : (
              <Empty>
                {workstation === null
                  ? "No policy change waits for you."
                  : `No policy change waits for ${workstation}.`}
              </Empty>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
