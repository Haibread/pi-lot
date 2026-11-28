// Kept out of the package index, like identity.ts, so the browser bundle never pulls node:crypto.
import { createHash } from "node:crypto";
import { type AppliedPolicy, canonicalPolicy, type WorkstationPolicy } from "./policy.ts";

export function policyHash(policy: WorkstationPolicy): string {
  return createHash("sha256").update(canonicalPolicy(policy)).digest("hex");
}

export function applied(policy: WorkstationPolicy, version: string | null): AppliedPolicy {
  return { policy, version, hash: policyHash(policy) };
}
