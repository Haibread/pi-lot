import type { Proposal, ProposalOutcome } from "@pi-lot/protocol";
import { Lock, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { ignoreEnter } from "./approval.tsx";
import type { CreatedTerminal, ResolvedProposal } from "./chat.ts";
import { count, shortTime } from "./model.ts";
import { href } from "./route.ts";
import { CreatedToken } from "./terminals.tsx";
import { Empty } from "./ui.tsx";

export type ApplyProposal = (proposal: Proposal) => Promise<string | null>;

export const PROPOSAL_OUTCOMES: Record<ProposalOutcome, string> = {
  applied: "Applied.",
  failed: "The hub could not apply it; the conversation says why.",
  stale: "No longer applies: what it changes moved since. Ask the hub to propose it again.",
  superseded: "Newer proposals replaced it.",
};

export function proposalMeta(proposal: Proposal): string {
  const where = proposal.file ?? "no file";
  return proposal.class === "passkey" ? `${where} · needs your passkey` : where;
}

type DiffLine = { kind: "add" | "del" | "ctx"; text: string };

export function diffLines(diff: string): DiffLine[] {
  return diff
    .split("\n")
    .filter((line) => !line.startsWith("+++ ") && !line.startsWith("--- "))
    .map((line) =>
      line.startsWith("+")
        ? { kind: "add", text: line }
        : line.startsWith("-")
          ? { kind: "del", text: `−${line.slice(1)}` }
          : { kind: "ctx", text: line },
    );
}

function Diff({ proposal }: { proposal: Proposal }) {
  const lines = diffLines(proposal.diff);
  const added = lines.filter((l) => l.kind === "add").length;
  const removed = lines.filter((l) => l.kind === "del").length;
  return (
    <figure className="cmd">
      <figcaption className="cmd-h">
        {proposal.file === null ? "Exact change" : `${proposal.file} · exact change`}
        {proposal.file === null ? null : (
          <span className="end num">
            {count(removed, "line")} removed · {added} added
          </span>
        )}
      </figcaption>
      <pre className="diff">
        {lines.map((line, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a diff is rendered once, never reordered.
          <span key={i} className={line.kind === "ctx" ? "ctx" : line.kind}>
            {line.text}
          </span>
        ))}
      </pre>
    </figure>
  );
}

function ProposalSheet({ proposal, apply }: { proposal: Proposal; apply: ApplyProposal }) {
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
  const onApply = async () => {
    setBusy(true);
    setError(null);
    setError(await apply(proposal));
    setBusy(false);
  };
  const passkey = proposal.class === "passkey";
  const titleId = `proposal-${proposal.id}-title`;
  return (
    // Focusable, so Esc closes it as soon as it opens; closing decides later.
    <section
      ref={sheet}
      className="sheet"
      aria-labelledby={titleId}
      onKeyDown={onKeyDown}
      tabIndex={-1}
    >
      <div className="sheet-band">
        <Lock className="icon" aria-hidden="true" />
        <span>
          <b>pi-lot</b> · proposed by the hub · checked by pi-lot · not session output
        </span>
      </div>
      <div className="sheet-body">
        <p className="reqline">
          <span>
            Proposal <span className="mono">{proposal.id}</span>
          </span>
          <span>{shortTime(new Date(proposal.createdAt).toISOString())}</span>
          <span>
            hash <span className="mono">{proposal.hash.slice(0, 8)}</span>
          </span>
          {passkey ? <span className="amber">widens · needs your passkey</span> : null}
        </p>
        <h2 className="sheet-title" id={titleId}>
          {proposal.summary}
        </h2>
        <Diff proposal={proposal} />
        {proposal.widens.length > 0 ? (
          <div>
            <div className="label">Why it needs your passkey</div>
            <ul className="rows kv">
              {proposal.widens.map((reason) => (
                <li className="row" key={reason}>
                  <span className="cell">{reason}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="decide">
          <button
            type="button"
            className="btn btn-primary btn-lg"
            disabled={busy}
            onKeyDown={ignoreEnter}
            onClick={onApply}
          >
            {passkey ? "Apply with your passkey" : "Apply"}
          </button>
          <p className="hint">
            Enter never applies · {passkey ? "asks for your passkey · " : ""}applies this change
            only, hash {proposal.hash.slice(0, 8)}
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

function Settled({
  resolved,
  created,
  onSaved,
}: {
  resolved: ResolvedProposal;
  created: CreatedTerminal | null;
  onSaved: () => void;
}) {
  return (
    <section className="sheet" aria-labelledby="h-proposal-settled">
      <div className="sheet-band">
        <Lock className="icon" aria-hidden="true" />
        <span>
          <b>pi-lot</b> · proposed by the hub · not session output
        </span>
      </div>
      <div className="sheet-body">
        <h2 className="sheet-title" id="h-proposal-settled">
          {resolved.proposal.summary}
        </h2>
        {created?.proposal === resolved.proposal.id ? (
          <CreatedToken name={created.name} token={created.token} onDone={onSaved} />
        ) : null}
        <div className="settled">
          <span>{PROPOSAL_OUTCOMES[resolved.outcome]}</span>
          <a className="btn btn-secondary" href={href("overview")}>
            Back to overview
          </a>
        </div>
      </div>
    </section>
  );
}

export function ProposalView({
  id,
  proposals,
  resolved,
  created,
  apply,
  onSaved,
}: {
  id: string | null;
  proposals: Proposal[];
  resolved: ResolvedProposal[];
  created: CreatedTerminal | null;
  apply: ApplyProposal;
  onSaved: () => void;
}) {
  const shown = proposals.find((p) => p.id === id) ?? null;
  const settled = shown ? null : (resolved.find((r) => r.proposal.id === id) ?? null);
  return (
    <section className="view v-approval" aria-labelledby="h-proposal">
      <div className="ap-bar">
        <a
          className="btn btn-ghost btn-icon"
          href={href("overview")}
          aria-label="Close, decide later"
        >
          <X className="icon" aria-hidden="true" />
        </a>
        <span className="ap-bar-title">Proposed change</span>
      </div>
      <div className="page">
        <div className="phead">
          <h1 id="h-proposal">Proposed change</h1>
          <span className="sub num">{proposals.length} pending</span>
        </div>
        <div className="ap-grid">
          <div className="ap-main">
            {shown ? (
              <ProposalSheet key={`${shown.id}-${shown.hash}`} proposal={shown} apply={apply} />
            ) : settled ? (
              <Settled resolved={settled} created={created} onSaved={onSaved} />
            ) : (
              <Empty>This proposal is no longer pending. Ask the hub to propose it again.</Empty>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
