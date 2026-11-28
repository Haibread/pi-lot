// The changes the hub's agent proposes to the configuration and the hub's state. The agent only
// proposes: this code validates a change, computes the diff the owner is shown and its hash,
// classes it, and on the owner's click checks the hash and that nothing moved since.
import { createHash, randomBytes } from "node:crypto";
import { renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  comparePolicies,
  type Proposal,
  type ProposalAnswer,
  ProposalChange,
  type ProposalOutcome,
  type WaitingSnapshot,
} from "@pi-lot/protocol";
import { policyHash } from "@pi-lot/protocol/policy-hash";
import { applyPatch, createTwoFilesPatch, structuredPatch } from "diff";
import { type Document, isMap, isSeq, parseDocument } from "yaml";
import { z } from "zod";
import { log } from "./log.ts";
import { POLICY_FILE, type PolicyFile, resolvePolicy } from "./policy.ts";
import type { Registry } from "./registry.ts";
import { type Project, parseHubFile, parsePolicyFile, readOptional } from "./settings.ts";
import { type WaitingRequests, waitingTitle } from "./waiting.ts";

export const MAX_PENDING_PROPOSALS = 5;

export type ProposalResult<T> = { ok: true; value: T } | { ok: false; error: string };

// An applied change, as the journal keeps it: who applied it from where, when, what it showed,
// and the change that undoes it, null when none can.
export interface ChangeRecord {
  id: number;
  at: number;
  channel: string;
  proposal: string;
  summary: string;
  diff: string;
  change: ProposalChange;
  inverse: ProposalChange | null;
}

export interface ChangeJournal {
  appendChange(record: Omit<ChangeRecord, "id">): number;
  lastChange(): ChangeRecord | null;
}

export interface PendingProposal {
  proposal: Proposal;
  // The file the change rewrites, its content when proposed (null when missing) and after.
  path: string | null;
  before: string | null;
  after: string | null;
  inverse: ProposalChange | null;
  // Why the inverse is null, for the owner who asks for an undo.
  noUndo: string | null;
}

// Who may reach the hub: the workstations, the passkeys and the terminal tokens. The server
// holds them and provides this; without it, no change to them is proposed.
export interface Credentials {
  pendingWorkstation(code: string): { name: string } | null;
  passkeys(): { id: string; createdAt: number }[];
  terminalRefusal(name: string): string | null;
  acceptWorkstation(code: string): ProposalResult<null>;
  // The token goes to the browser of that conversation only, never to the hub's conversation.
  createTerminal(conversationId: string, proposal: string, name: string): ProposalResult<null>;
  removePasskey(id: string): ProposalResult<null>;
}

export type ProposalEvent =
  | { type: "proposed"; proposal: Proposal }
  | { type: "resolved"; id: string; outcome: ProposalOutcome };

interface Draft {
  summary: string;
  path: string | null;
  before: string | null;
  after: string | null;
  diff: string;
  widens: string[];
  policies: Proposal["policies"];
  inverse: ProposalChange | null;
  noUndo: string | null;
}

type Json = z.infer<ReturnType<typeof z.json>>;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function isPlainObject(value: unknown): value is Record<string, Json> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Sets `value` at `path`, key by key where the document already holds a map there, so the
// comments and the layout of what stays survive.
function assign(doc: Document, path: Array<string | number>, value: Json): void {
  const node = doc.getIn(path, true);
  if (isPlainObject(value) && isMap(node)) {
    for (const pair of [...node.items]) {
      const key = String((pair.key as { value?: unknown })?.value ?? pair.key);
      if (!(key in value)) {
        node.delete(key);
      }
    }
    for (const [key, item] of Object.entries(value)) {
      assign(doc, [...path, key], item);
    }
    return;
  }
  if (Array.isArray(value) && isSeq(node)) {
    const seq = doc.createNode(value);
    seq.flow = node.flow === true;
    doc.setIn(path, seq);
    return;
  }
  doc.setIn(path, value);
}

const LAYOUT = { flowCollectionPadding: false };

// The yaml library prints some comments elsewhere than the owner wrote them (one after a key
// whose value is a block moves below it). Only what the edit changed is patched into the
// owner's text; a patch that does not read back as the edited document falls back to it.
function keepLayout(original: string, edited: string): string {
  const reprinted = parseDocument(original).toString(LAYOUT);
  if (reprinted === original) {
    return edited;
  }
  const patched = applyPatch(
    original,
    structuredPatch("", "", reprinted, edited, "", "", { context: 0 }),
  );
  return patched !== false && Bun.deepEquals(Bun.YAML.parse(patched), Bun.YAML.parse(edited))
    ? patched
    : edited;
}

function edit(
  before: string | null,
  name: string,
  apply: (doc: Document) => string | null,
): ProposalResult<string> {
  const doc = parseDocument(before ?? "");
  if (doc.errors.length > 0) {
    return { ok: false, error: `${name} does not parse: fix it by hand first` };
  }
  const problem = apply(doc);
  if (problem !== null) {
    return { ok: false, error: problem };
  }
  return { ok: true, value: keepLayout(before ?? "", doc.toString(LAYOUT)) };
}

function unifiedDiff(name: string, before: string | null, after: string): string {
  const patch = createTwoFilesPatch(name, name, before ?? "", after, "", "", { context: 3 });
  // Drop the header: the file is named beside the diff.
  return patch.split("\n").slice(4).join("\n").trimEnd();
}

function projectIndex(doc: Document, name: string): number {
  const projects = doc.get("projects", true);
  if (!isSeq(projects)) {
    return -1;
  }
  return projects.items.findIndex((item) => isMap(item) && item.get("name") === name);
}

function scopePath(scope: Extract<ProposalChange, { kind: "policy" }>["scope"]): string[] {
  return scope.kind === "base"
    ? ["base"]
    : [scope.kind === "workstation" ? "workstations" : "projects", scope.name];
}

function scopeText(scope: Extract<ProposalChange, { kind: "policy" }>["scope"]): string {
  return scope.kind === "base" ? "every workstation" : `the ${scope.kind} ${scope.name}`;
}

function rawSection(text: string | null, path: string[]): Json | null {
  let node: unknown = text === null ? null : Bun.YAML.parse(text);
  for (const key of path) {
    node = isPlainObject(node) ? node[key] : undefined;
  }
  return (node as Json | undefined) ?? null;
}

function noFile(): Pick<Draft, "path" | "before" | "after" | "policies" | "inverse"> {
  return { path: null, before: null, after: null, policies: [], inverse: null };
}

function snapshotLine(sign: "+" | "-", request: WaitingSnapshot): string {
  return `${sign} waiting: ${waitingTitle(request)} for ${request.workstations.join(" or ")}`;
}

export class Proposals {
  // A change of class `passkey` is refused when proposed while this is off: no channel applies
  // one with a passkey.
  passkeyProposals = false;
  credentials: Credentials | null = null;
  readonly #configFile: string | undefined;
  readonly #memoryDir: string;
  readonly #registry: Registry;
  readonly #waiting: WaitingRequests;
  readonly #journal: ChangeJournal | undefined;
  readonly #now: () => number;
  readonly #pending = new Map<string, PendingProposal>();
  readonly #listeners: Array<(event: ProposalEvent) => void> = [];

  constructor(options: {
    configFile: string | undefined;
    memoryDir: string;
    registry: Registry;
    waiting: WaitingRequests;
    journal?: ChangeJournal;
    now?: () => number;
  }) {
    this.#configFile = options.configFile;
    this.#memoryDir = options.memoryDir;
    this.#registry = options.registry;
    this.#waiting = options.waiting;
    this.#journal = options.journal;
    this.#now = options.now ?? Date.now;
  }

  onChange(listener: (event: ProposalEvent) => void): void {
    this.#listeners.push(listener);
  }

  list(): Proposal[] {
    return [...this.#pending.values()].map((p) => p.proposal);
  }

  get(id: string): PendingProposal | undefined {
    return this.#pending.get(id);
  }

  // `input` comes from the agent: anything that is not a change the hub knows is refused.
  propose(input: unknown, undoes: number | null = null): ProposalResult<Proposal> {
    const parsed = ProposalChange.safeParse(input);
    if (!parsed.success) {
      return { ok: false, error: z.prettifyError(parsed.error) };
    }
    const change = parsed.data;
    let draft: ProposalResult<Draft>;
    try {
      draft = this.#draft(change);
    } catch (error) {
      log.error("proposal.draft.failed", { kind: change.kind, error });
      return { ok: false, error: (error as Error).message };
    }
    if (!draft.ok) {
      return draft;
    }
    const d = draft.value;
    if (d.widens.length > 0 && !this.passkeyProposals) {
      return {
        ok: false,
        error: `this change widens what agents can do (${d.widens.join("; ")}): the owner makes it themselves, in the web interface or in the file`,
      };
    }
    let id = randomBytes(3).toString("hex");
    while (this.#pending.has(id)) {
      id = randomBytes(3).toString("hex");
    }
    const file = d.path === null ? null : d.path.endsWith(POLICY_FILE) ? "policy.yaml" : "hub.yaml";
    const proposal: Proposal = {
      id,
      class: d.widens.length > 0 ? "passkey" : "click",
      summary: d.summary,
      file,
      diff: d.diff,
      widens: d.widens,
      policies: d.policies,
      undoes,
      hash: sha256(
        JSON.stringify([id, change, file, d.diff, d.widens, d.policies, sha256(d.before ?? "")]),
      ),
      createdAt: this.#now(),
      change,
    };
    while (this.#pending.size >= MAX_PENDING_PROPOSALS) {
      const oldest = this.#pending.keys().next().value as string;
      this.#resolve(oldest, "superseded");
    }
    this.#pending.set(id, {
      proposal,
      path: d.path,
      before: d.before,
      after: d.after,
      inverse: d.inverse,
      noUndo: d.noUndo,
    });
    log.info("proposal.created", { id, kind: change.kind, class: proposal.class });
    this.#emit({ type: "proposed", proposal });
    return { ok: true, value: proposal };
  }

  // The inverse of the last applied change, as a proposal of its own.
  undo(): ProposalResult<Proposal> {
    const last = this.#journal?.lastChange() ?? null;
    if (last === null) {
      return { ok: false, error: "no change was applied" };
    }
    if (last.inverse === null) {
      return { ok: false, error: `change #${last.id} (${last.summary}) cannot be undone` };
    }
    return this.propose(last.inverse, last.id);
  }

  // The owner's click: it names a pending proposal by the hash they were shown. A proposal
  // whose file or state moved since is dropped: applying it would change what was not shown.
  check(answer: ProposalAnswer): ProposalResult<PendingProposal> {
    const pending = this.#pending.get(answer.id);
    if (!pending) {
      return { ok: false, error: `Proposal ${answer.id} is no longer pending.` };
    }
    if (pending.proposal.hash !== answer.hash) {
      log.warning("proposal.hash_mismatch", { id: answer.id });
      return { ok: false, error: `Proposal ${answer.id} does not match what was shown.` };
    }
    const moved = this.#moved(pending);
    if (moved !== null) {
      this.#resolve(answer.id, "stale");
      return {
        ok: false,
        error: `${moved} since proposal ${answer.id}: ask the hub to propose it again.`,
      };
    }
    return { ok: true, value: pending };
  }

  // Writes the new content through a file renamed over the old one, with the old one's mode.
  write(pending: PendingProposal): void {
    if (pending.path !== null && pending.after !== null) {
      this.#put(pending.path, pending.after);
    }
  }

  restore(pending: PendingProposal): void {
    if (pending.path !== null && pending.before !== null) {
      this.#put(pending.path, pending.before);
    }
  }

  applied(pending: PendingProposal, channel: string): number | null {
    const { proposal } = pending;
    const id =
      this.#journal?.appendChange({
        at: this.#now(),
        channel,
        proposal: proposal.id,
        summary: proposal.summary,
        diff: proposal.diff,
        change: proposal.change,
        inverse: pending.inverse,
      }) ?? null;
    log.info("proposal.applied", { id: proposal.id, change: id, channel });
    this.#resolve(proposal.id, "applied");
    return id;
  }

  failed(id: string): void {
    this.#resolve(id, "failed");
  }

  #resolve(id: string, outcome: ProposalOutcome): void {
    if (this.#pending.delete(id)) {
      log.info("proposal.resolved", { id, outcome });
      this.#emit({ type: "resolved", id, outcome });
    }
  }

  #emit(event: ProposalEvent): void {
    for (const listener of this.#listeners) {
      listener(event);
    }
  }

  #put(path: string, content: string): void {
    let mode = 0o600;
    try {
      mode = statSync(path).mode & 0o777;
    } catch {}
    const partial = `${path}.partial`;
    writeFileSync(partial, content, { mode });
    renameSync(partial, path);
  }

  #moved(pending: PendingProposal): string | null {
    const { change } = pending.proposal;
    if (pending.path !== null) {
      return readOptional(pending.path) === pending.before
        ? null
        : `${basename(pending.path)} changed`;
    }
    switch (change.kind) {
      case "grant.revoke":
        return this.#grant(change) ? null : `The grant was revoked`;
      case "waiting.cancel":
        return this.#waiting.get(change.id) ? null : `Request ${change.id} stopped waiting`;
      case "waiting.restore":
        return this.#waiting.get(change.request.id) ? `Request ${change.request.id} waits` : null;
      case "workstation.accept":
        return this.credentials?.pendingWorkstation(change.code)
          ? null
          : `No workstation waits with code ${change.code}`;
      case "passkey.remove":
        return this.credentials?.passkeys().some((p) => p.id === change.id)
          ? null
          : "The passkey was removed";
      default:
        return null;
    }
  }

  #grant(change: Extract<ProposalChange, { kind: "grant.revoke" }>) {
    return this.#registry.workers
      .get(change.workstation)
      ?.grants.find(
        (grant) => grant.rule.id === change.ruleId && grant.sessionId === change.sessionId,
      );
  }

  #workstationNames(...files: PolicyFile[]): string[] {
    return [
      ...new Set([
        ...this.#registry.workers.keys(),
        ...this.#registry.enrolled(),
        ...files.flatMap((file) => Object.keys(file.workstations)),
      ]),
    ].sort();
  }

  // What a change does to each workstation's policy: the hash each one is to hold, and what it
  // loosens, which takes a passkey.
  #policyEffects(
    before: { file: PolicyFile; projects: readonly Project[] },
    after: { file: PolicyFile; projects: readonly Project[] },
  ): { widens: string[]; policies: Proposal["policies"] } {
    const widens: string[] = [];
    const policies: Proposal["policies"] = [];
    const names = this.#workstationNames(before.file, after.file);
    // With no workstation known yet, the base and the projects still count for the next one.
    for (const name of names.length > 0 ? names : [null]) {
      const from = resolvePolicy(before.file, before.projects, name ?? "");
      const to = resolvePolicy(after.file, after.projects, name ?? "");
      const hash = policyHash(to);
      if (policyHash(from) === hash) {
        continue;
      }
      if (name !== null) {
        policies.push({ workstation: name, to: hash });
      }
      for (const loosened of comparePolicies(from, to).filter((c) => c.kind === "loosen")) {
        const where = loosened.directory === null ? "" : ` in ${loosened.directory}`;
        widens.push(`${name ?? "every workstation"}${where}: ${loosened.text}`);
      }
    }
    return { widens, policies };
  }

  #hubText(): ProposalResult<{ path: string; text: string | null; projects: Project[] }> {
    if (this.#configFile === undefined) {
      return { ok: false, error: "this hub has no configuration file" };
    }
    const text = readOptional(this.#configFile);
    const parsed = parseHubFile(text, "hub.yaml");
    if (!parsed.ok) {
      return {
        ok: false,
        error: `hub.yaml is not valid now, fix it by hand first: ${parsed.error}`,
      };
    }
    return { ok: true, value: { path: this.#configFile, text, projects: parsed.data.projects } };
  }

  #policyText(
    projects: readonly Project[],
  ): ProposalResult<{ text: string | null; file: PolicyFile }> {
    const text = readOptional(join(this.#memoryDir, POLICY_FILE));
    const parsed = parsePolicyFile(text, POLICY_FILE, projects);
    if (!parsed.ok) {
      return {
        ok: false,
        error: `policy.yaml is not valid now, fix it by hand first: ${parsed.error}`,
      };
    }
    return { ok: true, value: { text, file: parsed.data } };
  }

  #draft(change: ProposalChange): ProposalResult<Draft> {
    switch (change.kind) {
      case "config":
      case "project":
        return this.#draftHub(change);
      case "policy":
        return this.#draftPolicy(change);
      case "grant.revoke": {
        const grant = this.#grant(change);
        if (!grant) {
          return { ok: false, error: `${change.workstation} holds no such grant` };
        }
        const scope = change.sessionId === null ? "always" : `session ${change.sessionId}`;
        return {
          ok: true,
          value: {
            summary: `Revoke the ${change.sessionId === null ? "always" : "session"} grant for ${grant.rule.description} on ${change.workstation}.`,
            path: null,
            before: null,
            after: null,
            diff: `- grant (${scope}): ${grant.rule.description} [${grant.rule.id}] on ${change.workstation}`,
            widens: [],
            policies: [],
            inverse: null,
            noUndo: "a revoked grant comes back when the owner allows that rule again",
          },
        };
      }
      case "waiting.cancel": {
        const request = this.#waiting.get(change.id);
        if (!request) {
          return { ok: false, error: `no request ${change.id} is waiting` };
        }
        return {
          ok: true,
          value: {
            summary: `Cancel the waiting request ${waitingTitle(request)}.`,
            path: null,
            before: null,
            after: null,
            diff: snapshotLine("-", request),
            widens: [],
            policies: [],
            inverse: { kind: "waiting.restore", request: { ...request } },
            noUndo: null,
          },
        };
      }
      case "waiting.restore": {
        if (this.#waiting.get(change.request.id)) {
          return { ok: false, error: `request ${change.request.id} is already waiting` };
        }
        return {
          ok: true,
          value: {
            summary: `Put back the waiting request ${waitingTitle(change.request)}.`,
            path: null,
            before: null,
            after: null,
            diff: snapshotLine("+", change.request),
            widens: [],
            policies: [],
            inverse: { kind: "waiting.cancel", id: change.request.id },
            noUndo: null,
          },
        };
      }
      case "workstation.accept": {
        const workstation = this.credentials?.pendingWorkstation(change.code);
        if (!workstation) {
          return { ok: false, error: `no workstation waits with code ${change.code}` };
        }
        return {
          ok: true,
          value: {
            ...noFile(),
            summary: `Accept the workstation ${workstation.name}, whose code is ${change.code}.`,
            diff: `+ workstation ${workstation.name} (code ${change.code})`,
            widens: [`${workstation.name} may connect and run sessions`],
            noUndo: "a workstation is revoked from Machines",
          },
        };
      }
      case "terminal.create": {
        const refused =
          this.credentials === null
            ? "this hub has no terminal tokens"
            : this.credentials.terminalRefusal(change.name);
        if (refused !== null) {
          return { ok: false, error: refused };
        }
        return {
          ok: true,
          value: {
            ...noFile(),
            summary: `Create a terminal token named ${change.name}.`,
            diff: `+ terminal token ${change.name}`,
            widens: ["whoever holds the token follows and messages your sessions"],
            noUndo: "a terminal token is revoked from Machines",
          },
        };
      }
      case "passkey.remove": {
        const passkeys = this.credentials?.passkeys() ?? [];
        const passkey = passkeys.find((p) => p.id === change.id);
        if (!passkey) {
          return { ok: false, error: "no passkey has this id" };
        }
        if (passkeys.length === 1) {
          return { ok: false, error: "the last passkey cannot be removed" };
        }
        const added = new Date(passkey.createdAt).toISOString().slice(0, 10);
        return {
          ok: true,
          value: {
            ...noFile(),
            summary: `Remove the passkey ${change.id.slice(0, 8)}, added ${added}.`,
            diff: `- passkey ${change.id.slice(0, 8)}, added ${added}`,
            widens: ["it changes the passkeys that sign in to the hub"],
            noUndo: "a passkey is added again from the browser that holds it",
          },
        };
      }
    }
  }

  #draftHub(
    change: Extract<ProposalChange, { kind: "config" | "project" }>,
  ): ProposalResult<Draft> {
    const hub = this.#hubText();
    if (!hub.ok) {
      return hub;
    }
    const { path, text: before, projects: oldProjects } = hub.value;
    const policy = this.#policyText(oldProjects);
    if (!policy.ok) {
      return policy;
    }
    let summary: string;
    let inverse: ProposalChange;
    let after: ProposalResult<string>;
    if (change.kind === "config") {
      const { section, value } = change;
      summary = value === null ? `Remove ${section} from hub.yaml.` : `Set ${section} in hub.yaml.`;
      inverse = { kind: "config", section, value: rawSection(before, [section]) };
      after = edit(before, "hub.yaml", (doc) => {
        if (value === null) {
          doc.deleteIn([section]);
        } else {
          assign(doc, [section], value);
        }
        return null;
      });
    } else {
      const { name, value } = change;
      const old =
        (rawSection(before, ["projects"]) as Json[] | null)?.find(
          (p) => isPlainObject(p) && p.name === name,
        ) ?? null;
      summary =
        value === null
          ? `Remove the project ${name} from hub.yaml.`
          : `${old === null ? "Add" : "Change"} the project ${name} in hub.yaml.`;
      inverse = { kind: "project", name, value: old };
      after = edit(before, "hub.yaml", (doc) => {
        const index = projectIndex(doc, name);
        if (value === null) {
          if (index === -1) {
            return `hub.yaml declares no project ${name}`;
          }
          doc.deleteIn(["projects", index]);
          return null;
        }
        if (!isPlainObject(value)) {
          return "a project is an object";
        }
        if (value.name !== undefined && value.name !== name) {
          return `the project's name is ${name}; renaming is removing it and adding another`;
        }
        const project = { name, ...value };
        if (index !== -1) {
          assign(doc, ["projects", index], project);
        } else if (isSeq(doc.get("projects", true))) {
          (doc.get("projects", true) as { add: (v: unknown) => void }).add(doc.createNode(project));
        } else {
          doc.set("projects", doc.createNode([project]));
        }
        return null;
      });
    }
    if (!after.ok) {
      return after;
    }
    if (after.value === (before ?? "")) {
      return { ok: false, error: "this changes nothing in hub.yaml" };
    }
    const parsed = parseHubFile(after.value, "hub.yaml");
    if (!parsed.ok) {
      return { ok: false, error: `the result is not a valid hub.yaml: ${parsed.error}` };
    }
    const newPolicy = parsePolicyFile(policy.value.text, POLICY_FILE, parsed.data.projects);
    if (!newPolicy.ok) {
      return { ok: false, error: `policy.yaml would no longer be valid: ${newPolicy.error}` };
    }
    const effects = this.#policyEffects(
      { file: policy.value.file, projects: oldProjects },
      { file: newPolicy.data, projects: parsed.data.projects },
    );
    const widens = [...effects.widens];
    const oldBackup = rawSection(before, ["backup", "recipient"]);
    const newBackup = parsed.data.backup?.recipient ?? null;
    if (newBackup !== null && newBackup !== oldBackup) {
      widens.push("the backups are encrypted for another age key, whose holder can read them");
    }
    return {
      ok: true,
      value: {
        summary,
        path,
        before,
        after: after.value,
        diff: unifiedDiff("hub.yaml", before, after.value),
        widens,
        policies: effects.policies,
        inverse,
        noUndo: null,
      },
    };
  }

  #draftPolicy(change: Extract<ProposalChange, { kind: "policy" }>): ProposalResult<Draft> {
    const hub = this.#hubText();
    if (!hub.ok) {
      return hub;
    }
    const { projects } = hub.value;
    const policy = this.#policyText(projects);
    if (!policy.ok) {
      return policy;
    }
    const before = policy.value.text;
    const path = scopePath(change.scope);
    const after = edit(before, POLICY_FILE, (doc) => {
      if (change.value === null) {
        if (!doc.hasIn(path)) {
          return `policy.yaml has no entry for ${scopeText(change.scope)}`;
        }
        doc.deleteIn(path);
      } else {
        assign(doc, path, change.value);
      }
      return null;
    });
    if (!after.ok) {
      return after;
    }
    if (after.value === (before ?? "")) {
      return { ok: false, error: "this changes nothing in policy.yaml" };
    }
    const parsed = parsePolicyFile(after.value, POLICY_FILE, projects);
    if (!parsed.ok) {
      return { ok: false, error: `the result is not a valid policy.yaml: ${parsed.error}` };
    }
    const effects = this.#policyEffects(
      { file: policy.value.file, projects },
      { file: parsed.data, projects },
    );
    return {
      ok: true,
      value: {
        summary:
          change.value === null
            ? `Remove the policy entry of ${scopeText(change.scope)}.`
            : `Change the policy of ${scopeText(change.scope)}.`,
        path: join(this.#memoryDir, POLICY_FILE),
        before,
        after: after.value,
        diff: unifiedDiff(POLICY_FILE, before, after.value),
        widens: effects.widens,
        policies: effects.policies,
        inverse: { kind: "policy", scope: change.scope, value: rawSection(before, path) },
        noUndo: null,
      },
    };
  }
}
