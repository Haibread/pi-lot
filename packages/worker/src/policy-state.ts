// The policy this workstation applies, as the hub last pushed it, kept across restarts. An
// update that hardens applies at once; one that loosens applies only with the owner's approval
// of that exact change, and is refused otherwise.
import { realpathSync } from "node:fs";
import {
  type AppliedPolicy,
  comparePolicies,
  DEFAULT_POLICY,
  type HubCommand,
  loosens,
  type PolicyProfile,
  profileFor,
  type WorkstationPolicy,
} from "@pi-lot/protocol";
import { applied, policyHash } from "@pi-lot/protocol/policy-hash";
import { log } from "./log.ts";

export interface PolicyStore {
  policy(): AppliedPolicy | null;
  setPolicy(policy: AppliedPolicy): void;
}

export type PolicyUpdate = HubCommand<"policy.update">["body"];

export type UpdateOutcome =
  | { applied: true; previous: AppliedPolicy; current: AppliedPolicy }
  | { applied: false; reason: string; current: AppliedPolicy };

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// Sessions are matched by their directory with symbolic links resolved, so the policy's
// directories are too, where they exist on this workstation.
function resolved(policy: WorkstationPolicy): WorkstationPolicy {
  return {
    base: policy.base,
    directories: policy.directories.map((d) => ({ ...d, path: realpathOr(d.path) })),
  };
}

export class WorkerPolicy {
  #store: PolicyStore | undefined;
  #current: AppliedPolicy;
  #resolved: WorkstationPolicy;

  constructor(options: { store?: PolicyStore; initial?: WorkstationPolicy } = {}) {
    this.#store = options.store;
    this.#current = this.#store?.policy() ?? applied(options.initial ?? DEFAULT_POLICY, null);
    this.#resolved = resolved(this.#current.policy);
  }

  get current(): AppliedPolicy {
    return this.#current;
  }

  profileFor(dir: string): PolicyProfile {
    return profileFor(this.#resolved, dir);
  }

  update(update: PolicyUpdate): UpdateOutcome {
    const previous = this.#current;
    const changes = comparePolicies(previous.policy, update.policy);
    if (loosens(changes)) {
      const to = policyHash(update.policy);
      const { approval } = update;
      const reason =
        approval === null
          ? "it loosens the policy without the owner's approval"
          : approval.from !== previous.hash || approval.to !== to
            ? "the owner's approval is for another change"
            : null;
      if (reason !== null) {
        log.warning("policy.refused", { version: update.version, reason });
        return { applied: false, reason, current: previous };
      }
    }
    this.#current = applied(update.policy, update.version);
    this.#resolved = resolved(update.policy);
    this.#store?.setPolicy(this.#current);
    log.info("policy.applied", {
      version: update.version,
      hardens: changes.filter((c) => c.kind === "harden").length,
      loosens: changes.filter((c) => c.kind === "loosen").length,
    });
    return { applied: true, previous, current: this.#current };
  }
}
