import { shortCode, verifyHello } from "@pi-lot/protocol/identity";
import { log } from "./log.ts";
import type { Store, StoredWorkstation } from "./store.ts";

export const MAX_PENDING = 10;

export type HelloVerdict =
  | { kind: "accepted"; workstation: StoredWorkstation }
  | { kind: "pending"; code: string }
  | { kind: "revoked" }
  | { kind: "refused"; reason: string };

export type Decision = "approve" | "reject" | "revoke";

export type DecisionResult = { ok: true } | { ok: false; error: string };

export type DecisionListener = (workstation: StoredWorkstation, decision: Decision) => void;

// Which keys may connect as which workstation. The hub is the source of truth for a
// workstation's name and role: the name a worker announces only matters while it is pending.
export class Workstations {
  readonly #store: Store;
  readonly #listeners = new Set<DecisionListener>();

  constructor(store: Store) {
    this.#store = store;
  }

  onDecision(listener: DecisionListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  list(): StoredWorkstation[] {
    return this.#store.workstations();
  }

  check(
    hello: { publicKey: string; signature: string; name: string },
    nonce: string,
  ): HelloVerdict {
    if (!verifyHello({ ...hello, nonce })) {
      return { kind: "refused", reason: "the signature does not match the challenge" };
    }
    const known = this.#store.workstation(hello.publicKey);
    if (known?.status === "approved") {
      return { kind: "accepted", workstation: known };
    }
    if (known?.status === "revoked") {
      return { kind: "revoked" };
    }
    if (known?.status === "pending") {
      return { kind: "pending", code: known.code };
    }
    const pending = this.list().filter((w) => w.status === "pending").length;
    if (pending >= MAX_PENDING) {
      return { kind: "refused", reason: "too many workstations are already waiting for approval" };
    }
    const code = shortCode(hello.publicKey);
    this.#store.addPendingWorkstation({ publicKey: hello.publicKey, name: hello.name, code });
    log.warning("workstation.pending", { name: hello.name, code });
    return { kind: "pending", code };
  }

  decide(publicKey: string, decision: Decision): DecisionResult {
    const workstation = this.#store.workstation(publicKey);
    if (!workstation) {
      return { ok: false, error: "This workstation is not known to the hub." };
    }
    if (decision === "approve") {
      if (workstation.status !== "pending") {
        return { ok: false, error: `${workstation.name} is not waiting for approval.` };
      }
      const clash = this.list().find((w) => w.status === "approved" && w.name === workstation.name);
      if (clash) {
        return {
          ok: false,
          error: `A workstation named ${workstation.name} is already enrolled; start this one with another --name.`,
        };
      }
      this.#store.decideWorkstation(publicKey, "approved", "dev");
    } else if (decision === "reject") {
      if (workstation.status !== "pending") {
        return { ok: false, error: `${workstation.name} is not waiting for approval.` };
      }
      this.#store.decideWorkstation(publicKey, "revoked", null);
    } else {
      if (workstation.status !== "approved") {
        return { ok: false, error: `${workstation.name} is not enrolled.` };
      }
      this.#store.decideWorkstation(publicKey, "revoked", null);
    }
    log.info("workstation.decided", { name: workstation.name, code: workstation.code, decision });
    for (const listener of this.#listeners) {
      listener(workstation, decision);
    }
    return { ok: true };
  }
}
