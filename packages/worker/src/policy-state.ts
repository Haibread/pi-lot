// The policy this workstation applies, as the hub last pushed it, kept across restarts. An
// update that hardens applies at once; one that loosens applies only with the owner's approval
// of that exact change on this workstation, and is refused otherwise. The worker decides on the
// policy with its directories resolved here, symbolic links included, never on the paths as
// the hub wrote them.
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  type AppliedPolicy,
  canonicalPolicy,
  comparePolicies,
  DEFAULT_POLICY,
  type HubCommand,
  loosens,
  type PolicyChange,
  type PolicyProfile,
  profileFor,
  strictestPolicy,
  strictestProfile,
  type WorkstationPolicy,
} from "@pi-lot/protocol";
import { applied, policyHash } from "@pi-lot/protocol/policy-hash";
import { log } from "./log.ts";

// The policy as the hub sent it, and its directories as they resolved when it was applied.
export interface StoredPolicy {
  applied: AppliedPolicy;
  resolved: WorkstationPolicy;
}

export interface PolicyStore {
  // Throws when a stored policy cannot be read: the worker must not start on a looser one.
  policy(): StoredPolicy | null;
  setPolicy(policy: StoredPolicy): void;
}

export type PolicyUpdate = HubCommand<"policy.update">["body"];

export type UpdateOutcome =
  | { applied: true; previous: AppliedPolicy; current: AppliedPolicy }
  | { applied: false; reason: string; changes: PolicyChange[]; current: AppliedPolicy };

// The longest part of the path that exists, with its links resolved, then the rest as written:
// a project directory not created yet still resolves through a linked parent.
export function resolvePath(path: string): string {
  const rest: string[] = [];
  let head = path;
  for (;;) {
    try {
      return join(realpathSync(head), ...rest.reverse());
    } catch {
      if (head === dirname(head)) {
        return path;
      }
      rest.push(basename(head));
      head = dirname(head);
    }
  }
}

// Directories that resolve to the same place get the strictest of their profiles, whatever the
// order the hub listed them in.
export function resolvePolicy(policy: WorkstationPolicy): WorkstationPolicy {
  const byPath = new Map<string, PolicyProfile>();
  const sorted = [...policy.directories].sort((a, b) => a.path.localeCompare(b.path));
  for (const entry of sorted) {
    const path = resolvePath(entry.path);
    const known = byPath.get(path);
    byPath.set(path, known ? strictestProfile(known, entry.profile) : entry.profile);
  }
  return {
    base: policy.base,
    directories: [...byPath].map(([path, profile]) => ({ path, profile })),
  };
}

function allProfiles(policy: WorkstationPolicy): PolicyProfile {
  return policy.directories.reduce((p, d) => strictestProfile(p, d.profile), policy.base);
}

export class WorkerPolicy {
  #name: string;
  #store: PolicyStore | undefined;
  #current: AppliedPolicy;
  #resolved: WorkstationPolicy;

  constructor(options: { name: string; store?: PolicyStore; initial?: WorkstationPolicy }) {
    this.#name = options.name;
    this.#store = options.store;
    const stored = this.#store?.policy() ?? null;
    this.#current = stored?.applied ?? applied(options.initial ?? DEFAULT_POLICY, null);
    this.#resolved = stored?.resolved ?? resolvePolicy(this.#current.policy);
  }

  get current(): AppliedPolicy {
    return this.#current;
  }

  // What applies now: the policy as resolved when applied, and, once a link or a directory has
  // changed since, the strictest of that and how it resolves now, so no change on disk loosens
  // it without the owner.
  effective(): WorkstationPolicy {
    const now = resolvePolicy(this.#current.policy);
    if (canonicalPolicy(now) === canonicalPolicy(this.#resolved)) {
      return this.#resolved;
    }
    log.debug("policy.resolution_changed", { version: this.#current.version });
    return strictestPolicy(this.#resolved, now);
  }

  // A session whose directory is unknown gets the strictest of every profile.
  profileFor(dir: string | null): PolicyProfile {
    const policy = this.effective();
    return dir === null ? allProfiles(policy) : profileFor(policy, dir);
  }

  update(update: PolicyUpdate): UpdateOutcome {
    const previous = this.#current;
    const resolved = resolvePolicy(update.policy);
    const changes = comparePolicies(this.effective(), resolved);
    if (loosens(changes)) {
      const to = policyHash(update.policy);
      const { approval } = update;
      const reason =
        approval === null
          ? "it loosens the policy without the owner's approval"
          : approval.workstation !== this.#name ||
              approval.from !== previous.hash ||
              approval.to !== to
            ? "the owner's approval is for another change"
            : null;
      if (reason !== null) {
        log.warning("policy.refused", { version: update.version, reason });
        return {
          applied: false,
          reason,
          changes: changes.filter((c) => c.kind === "loosen"),
          current: previous,
        };
      }
    }
    this.#current = applied(update.policy, update.version);
    this.#resolved = resolved;
    this.#store?.setPolicy({ applied: this.#current, resolved });
    log.info("policy.applied", {
      version: update.version,
      hardens: changes.filter((c) => c.kind === "harden").length,
      loosens: changes.filter((c) => c.kind === "loosen").length,
    });
    return { applied: true, previous, current: this.#current };
  }
}
