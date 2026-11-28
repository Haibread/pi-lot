// The workstations' policy profiles, declared by the owner in `policy.yaml` in the memory
// directory, and pushed to each workstation with `policy.update`. What hardens a workstation's
// policy goes at once; what loosens it waits for the owner's approval from a signed-in browser.

import { normalize } from "node:path";
import {
  type AppliedPolicy,
  BranchName,
  type ClientPolicyChange,
  comparePolicies,
  DEFAULT_PROFILE,
  type HubCommand,
  loosens,
  type PolicyApproval,
  type PolicyChange,
  type PolicyProfile,
  RuleCommand,
  RuleId,
  strictestPolicy,
  WorkstationName,
  type WorkstationPolicy,
} from "@pi-lot/protocol";
import { applied, policyHash } from "@pi-lot/protocol/policy-hash";
import { z } from "zod";
import { log } from "./log.ts";
import type { Registry } from "./registry.ts";
import type { Project } from "./settings.ts";

export const POLICY_FILE = "policy.yaml";

const RuleSpec = z.strictObject({
  id: RuleId,
  command: RuleCommand,
  description: z.string().min(1).max(200).optional(),
  sensitive: z.boolean().default(false),
});

// What a scope changes of the wider one: `push` fields replace its own, and `rules` merge by
// id, a rule with an id already there replacing it.
const Adjustment = z.strictObject({
  push: z
    .strictObject({ branches: z.array(BranchName).optional(), sensitive: z.boolean().optional() })
    .optional(),
  rules: z
    .array(RuleSpec)
    .default([])
    .refine((rules) => new Set(rules.map((r) => r.id)).size === rules.length, {
      message: "rule ids must be unique",
    }),
});
type Adjustment = z.infer<typeof Adjustment>;

export const PolicyFile = z.strictObject({
  base: Adjustment.optional(),
  workstations: z.record(WorkstationName, Adjustment).default({}),
  // Keyed by the names of the projects `hub.yaml` declares.
  projects: z.record(z.string(), Adjustment).default({}),
});
export type PolicyFile = z.infer<typeof PolicyFile>;

export const EMPTY_POLICY_FILE: PolicyFile = { workstations: {}, projects: {} };

// The one written form of a directory: `/r/a/` and `/r/./a` are `/r/a`.
export function normalDirectory(path: string): string {
  const normal = normalize(path);
  return normal.length > 1 ? normal.replace(/\/+$/, "") : normal;
}

// The projects the file adjusts must be declared, each in a directory of its own, however the
// directory is written.
export function checkPolicyFile(file: PolicyFile, projects: readonly Project[]): string | null {
  const unknown = Object.keys(file.projects).filter(
    (name) => !projects.some((p) => p.name === name),
  );
  if (unknown.length > 0) {
    return `projects not declared in hub.yaml: ${unknown.join(", ")}`;
  }
  const adjusted = projects.filter((p) => file.projects[p.name] !== undefined);
  for (const project of adjusted) {
    const path = normalDirectory(project.path);
    const other = adjusted.find((p) => p !== project && normalDirectory(p.path) === path);
    if (other) {
      return `projects ${project.name} and ${other.name} share the directory ${path}`;
    }
  }
  return null;
}

function adjust(profile: PolicyProfile, adjustment: Adjustment | undefined): PolicyProfile {
  if (!adjustment) {
    return profile;
  }
  const rules = [...profile.rules];
  for (const spec of adjustment.rules) {
    const rule = {
      id: spec.id,
      command: spec.command,
      description: spec.description ?? spec.command,
      sensitive: spec.sensitive,
    };
    const index = rules.findIndex((r) => r.id === rule.id);
    if (index === -1) {
      rules.push(rule);
    } else {
      rules[index] = rule;
    }
  }
  return {
    push: {
      branches: adjustment.push?.branches ?? profile.push.branches,
      sensitive: adjustment.push?.sensitive ?? profile.push.sensitive,
    },
    rules,
  };
}

// The built-in profile, then the file's base, then the workstation's entry; each adjusted
// project's directory gets that profile with the project's entry on top.
export function resolvePolicy(
  file: PolicyFile,
  projects: readonly Project[],
  workstation: string,
): WorkstationPolicy {
  const base = adjust(adjust(DEFAULT_PROFILE, file.base), file.workstations[workstation]);
  return {
    base,
    directories: projects
      .filter((p) => file.projects[p.name] !== undefined)
      .map((p) => ({
        path: normalDirectory(p.path),
        profile: adjust(base, file.projects[p.name]),
      })),
  };
}

interface Pending {
  version: string | null;
  from: string;
  to: string;
  policy: WorkstationPolicy;
  loosens: PolicyChange[];
  hardened: PolicyChange[];
}

export type PolicyResult = { ok: true } | { ok: false; error: string };

export interface PolicyState {
  workstation: string;
  version: string | null;
  upToDate: boolean;
  refused: string | null;
}

export class Policies {
  #registry: Registry;
  #alert: (text: string) => void;
  #file: PolicyFile = EMPTY_POLICY_FILE;
  #projects: readonly Project[] = [];
  #version: string | null = null;
  // What each workstation holds once the updates queued to it are applied, from its last report
  // and what was sent since.
  #expected = new Map<string, AppliedPolicy>();
  #pending = new Map<string, Pending>();
  // The last update each workstation refused, by the hash of the policy sent, with what it found
  // loosening once its directories resolved: sent again, it would be refused again, so the owner
  // decides instead.
  #refused = new Map<string, { to: string; changes: PolicyChange[]; reason: string }>();
  #listeners: Array<() => void> = [];

  constructor(options: { registry: Registry; alert: (text: string) => void }) {
    this.#registry = options.registry;
    this.#alert = options.alert;
  }

  onChange(listener: () => void): void {
    this.#listeners.push(listener);
  }

  configure(file: PolicyFile, projects: readonly Project[], version: string | null): void {
    this.#file = file;
    this.#projects = projects;
    this.#version = version;
    for (const name of this.#expected.keys()) {
      this.#reconcile(name);
    }
    this.#changed();
  }

  desired(workstation: string): WorkstationPolicy {
    return resolvePolicy(this.#file, this.#projects, workstation);
  }

  // What the workstation reports: in its hello, or after an update it applied.
  reported(workstation: string, current: AppliedPolicy): void {
    this.#expected.set(workstation, current);
    this.#reconcile(workstation);
    this.#changed();
  }

  refused(
    workstation: string,
    body: {
      version: string | null;
      to: string;
      reason: string;
      changes: PolicyChange[];
      current: AppliedPolicy;
    },
  ): void {
    log.warning("policy.refused", {
      worker: workstation,
      version: body.version,
      reason: body.reason,
    });
    this.#alert(
      `${workstation} refused the policy${body.version === null ? "" : ` at ${body.version}`}: ${body.reason}.`,
    );
    this.#refused.set(workstation, { to: body.to, changes: body.changes, reason: body.reason });
    this.reported(workstation, body.current);
  }

  current(workstation: string): AppliedPolicy | undefined {
    return this.#expected.get(workstation);
  }

  // Each workstation that reported its policy: the version it holds once what was sent to it is
  // applied, whether that is what the file asks for, and why it refused the last update it did.
  states(): PolicyState[] {
    return [...this.#expected].map(([workstation, current]) => ({
      workstation,
      version: current.version,
      upToDate: current.hash === policyHash(this.desired(workstation)),
      refused: this.#refused.get(workstation)?.reason ?? null,
    }));
  }

  // Called by the hub's code for the owner's click in a signed-in browser, never by a tool. It
  // names the change the owner saw by its two hashes: once the workstation's policy has moved,
  // the same click would loosen more than they read, so it does nothing.
  approve(workstation: string, approval: PolicyApproval): PolicyResult {
    const pending = this.#pending.get(workstation);
    const current = this.#expected.get(workstation);
    if (
      !pending ||
      pending.from !== approval.from ||
      pending.to !== approval.to ||
      current?.hash !== pending.from
    ) {
      return { ok: false, error: "This policy change is no longer pending." };
    }
    if (
      !this.#send(workstation, {
        policy: pending.policy,
        version: pending.version,
        approval: { workstation, from: pending.from, to: pending.to },
      })
    ) {
      return {
        ok: false,
        error: `${workstation}'s queue is full: the change waits until it drains.`,
      };
    }
    log.info("policy.approved", { worker: workstation, version: pending.version });
    this.#pending.delete(workstation);
    this.#refused.delete(workstation);
    this.#changed();
    return { ok: true };
  }

  pending(): ClientPolicyChange[] {
    return [...this.#pending].map(([workstation, p]) => ({
      workstation,
      version: p.version,
      from: p.from,
      to: p.to,
      loosens: p.loosens,
      hardened: p.hardened,
    }));
  }

  #reconcile(workstation: string): void {
    const current = this.#expected.get(workstation);
    if (!current) {
      return;
    }
    const desired = this.desired(workstation);
    const to = policyHash(desired);
    if (to === current.hash) {
      // The workstation holds what the file asks for: what it refused before no longer applies.
      this.#pending.delete(workstation);
      this.#refused.delete(workstation);
      return;
    }
    const refused = this.#refused.get(workstation);
    const refusedFor = (hash: string) => (refused?.to === hash ? refused.changes : []);
    const changes = comparePolicies(current.policy, desired);
    if (!loosens(changes) && refused?.to !== to) {
      this.#send(workstation, { policy: desired, version: this.#version, approval: null });
      this.#pending.delete(workstation);
      return;
    }
    const hardened = changes.filter((c) => c.kind === "harden");
    let from = current;
    let found = refusedFor(to);
    if (hardened.length > 0) {
      const strictest = strictestPolicy(current.policy, desired);
      const hash = policyHash(strictest);
      if (refused?.to === hash) {
        found = [...found, ...refused.changes];
      } else {
        this.#send(workstation, { policy: strictest, version: this.#version, approval: null });
        from = applied(strictest, this.#version);
      }
    }
    // Once the hardening part is applied, the next report shows only the loosening: the sheet
    // keeps listing what was applied for this same change.
    const previous = this.#pending.get(workstation);
    const kept = hardened.length === 0 && previous?.to === to ? previous.hardened : hardened;
    if (previous?.to !== to) {
      this.#alert(
        `${this.#version === null ? POLICY_FILE : `${POLICY_FILE} at ${this.#version}`} loosens the policy of ${workstation}: it waits for your approval in the web interface.`,
      );
    }
    const loosening = [
      ...comparePolicies(from.policy, desired).filter((c) => c.kind === "loosen"),
      ...found,
    ];
    this.#pending.set(workstation, {
      version: this.#version,
      from: from.hash,
      to,
      policy: desired,
      loosens: loosening.filter(
        (c, i) =>
          loosening.findIndex((d) => d.directory === c.directory && d.text === c.text) === i,
      ),
      hardened: kept,
    });
  }

  #send(workstation: string, body: HubCommand<"policy.update">["body"]): boolean {
    const record = this.#registry.workers.get(workstation);
    if (!record?.send({ type: "policy.update", body })) {
      log.error("policy.update.unsent", { worker: workstation, version: body.version });
      return false;
    }
    this.#expected.set(workstation, applied(body.policy, body.version));
    log.info("policy.update.sent", {
      worker: workstation,
      version: body.version,
      approved: body.approval !== null,
    });
    return true;
  }

  #changed(): void {
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
