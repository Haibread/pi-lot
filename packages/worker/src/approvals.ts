import { createHash, randomBytes } from "node:crypto";
import type {
  AppliedPolicy,
  ApprovalAnswer,
  ApprovalGrant,
  ApprovalOutcome,
  ApprovalRequest,
  ApprovalRevoke,
  ApprovalScope,
  PolicyProfile,
  WorkerEvent,
} from "@pi-lot/protocol";
import { ruleDefinitions } from "@pi-lot/protocol";
import type { Server } from "bun";
import { z } from "zod";
import { log } from "./log.ts";
import { evaluate, type PolicyRule } from "./policy.ts";
import type { GrantStore } from "./store.ts";

export type GateDecision = { decision: "allow" } | { decision: "block"; reason: string };

export interface ApprovalsOptions {
  policy: { profileFor(dir: string | null): PolicyProfile };
  emit: (event: WorkerEvent) => void;
  currentBranch: (cwd: string) => Promise<string | null>;
  // Where "always" grants persist; without one they last as long as the process.
  grants?: GrantStore;
  now?: () => Date;
  newRequestId?: () => string;
}

interface Gate {
  sessionId: string;
  cwd: string;
  dir: string | null;
}

interface Pending {
  request: ApprovalRequest;
  settle: (outcome: ApprovalOutcome, scope?: ApprovalScope) => void;
}

const DecideBody = z.object({ toolName: z.string().min(1), input: z.unknown() });

const BLOCK_REASONS: Record<Exclude<ApprovalOutcome, "approved" | "superseded">, string> = {
  denied: "The user denied this command.",
  cancelled: "The approval request was cancelled.",
  interrupted: "The approval request was interrupted before the user answered.",
};

export function commandHash(parts: {
  sessionId: string;
  tool: string;
  cwd: string;
  command: string;
}) {
  return createHash("sha256")
    .update(JSON.stringify([parts.sessionId, parts.tool, parts.cwd, parts.command]))
    .digest("hex");
}

// The local endpoint the interception extension calls before every tool call. It accepts
// requests for a decision, never answers: those only arrive from the hub as approval.answer.
export class Approvals {
  #options: ApprovalsOptions;
  #server: Server<undefined> | null = null;
  #gates = new Map<string, Gate>();
  #pending = new Map<string, Pending>();
  #sessionGrants = new Map<string, Map<string, ApprovalGrant>>();
  #alwaysGrants = new Map<string, ApprovalGrant>();

  constructor(options: ApprovalsOptions) {
    this.#options = options;
    for (const stored of options.grants?.grants() ?? []) {
      this.#alwaysGrants.set(stored.ruleId, {
        rule: { id: stored.ruleId, description: stored.description },
        sessionId: null,
        grantedAt: stored.grantedAt,
      });
    }
  }

  get url(): string {
    if (!this.#server) {
      throw new Error("approvals endpoint not started");
    }
    return this.#server.url.href.replace(/\/$/, "");
  }

  start(): void {
    this.#server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      routes: {
        "/decide": { POST: (request) => this.#decide(request) },
      },
      fetch: () => new Response("not found", { status: 404 }),
    });
    log.debug("approvals.listening", { url: this.url });
  }

  async stop(): Promise<void> {
    for (const pending of this.#pending.values()) {
      pending.settle("interrupted");
    }
    await this.#server?.stop(true);
  }

  // `dir` is the directory the hub asked for, whose policy profile applies; `cwd` is where the
  // session runs, its worktree for a writing session.
  register(
    sessionId: string,
    cwd: string,
    dir: string | null = cwd,
  ): { url: string; token: string } {
    const token = randomBytes(32).toString("hex");
    this.#gates.set(token, { sessionId, cwd, dir });
    return { url: this.url, token };
  }

  unregister(sessionId: string): void {
    for (const [token, gate] of this.#gates) {
      if (gate.sessionId === sessionId) {
        this.#gates.delete(token);
      }
    }
    if (this.#sessionGrants.delete(sessionId)) {
      this.#emitGrants();
    }
    this.#settleSession(sessionId, "interrupted");
  }

  cancelSession(sessionId: string): void {
    this.#settleSession(sessionId, "cancelled");
  }

  pending(): ApprovalRequest[] {
    return [...this.#pending.values()].map(({ request }) => request);
  }

  grants(): ApprovalGrant[] {
    return [
      ...this.#alwaysGrants.values(),
      ...[...this.#sessionGrants.values()].flatMap((grants) => [...grants.values()]),
    ];
  }

  // Revoking only hardens, so it applies at once: the rule's next match asks again.
  revoke({ ruleId, sessionId }: ApprovalRevoke): void {
    let removed: boolean;
    if (sessionId === null) {
      removed = this.#alwaysGrants.delete(ruleId);
      this.#options.grants?.removeGrant(ruleId);
    } else {
      removed = this.#sessionGrants.get(sessionId)?.delete(ruleId) === true;
    }
    if (removed) {
      log.info("approval.grant.revoked", { rule: ruleId, sessionId });
    } else {
      log.warning("approval.grant.unknown", { rule: ruleId, sessionId });
    }
    this.#emitGrants();
  }

  // A grant covers a rule as it was defined when the owner gave it: once a new policy changes
  // the rule's definition, or drops the rule, its grants end, and its next match asks again.
  policyChanged(previous: AppliedPolicy, next: AppliedPolicy): void {
    const before = ruleDefinitions(previous.policy);
    const after = ruleDefinitions(next.policy);
    const changed = (ruleId: string) => before.get(ruleId) !== after.get(ruleId);
    let removed = 0;
    for (const ruleId of [...this.#alwaysGrants.keys()]) {
      if (changed(ruleId)) {
        this.#alwaysGrants.delete(ruleId);
        this.#options.grants?.removeGrant(ruleId);
        removed++;
      }
    }
    for (const grants of this.#sessionGrants.values()) {
      for (const ruleId of [...grants.keys()]) {
        if (changed(ruleId)) {
          grants.delete(ruleId);
          removed++;
        }
      }
    }
    if (removed > 0) {
      log.info("approval.grants.ended_by_policy", { removed });
      this.#emitGrants();
    }
    // A request raised under the old definition offers scopes the new one may not: it ends, and
    // its call is judged again.
    for (const pending of [...this.#pending.values()]) {
      if (changed(pending.request.rule.id)) {
        pending.settle("superseded");
      }
    }
  }

  answer(answer: ApprovalAnswer): void {
    const pending = this.#pending.get(answer.requestId);
    if (!pending) {
      log.warning("approval.answer.unknown", { requestId: answer.requestId });
      return;
    }
    if (pending.request.commandHash !== answer.commandHash) {
      log.warning("approval.answer.hash_mismatch", { requestId: answer.requestId });
      return;
    }
    if (answer.decision === "deny") {
      pending.settle("denied");
      return;
    }
    if (!pending.request.scopes.includes(answer.scope)) {
      log.warning("approval.answer.scope_refused", {
        requestId: answer.requestId,
        scope: answer.scope,
      });
      return;
    }
    pending.settle("approved", answer.scope);
  }

  #settleSession(sessionId: string, outcome: ApprovalOutcome): void {
    for (const pending of [...this.#pending.values()]) {
      if (pending.request.sessionId === sessionId) {
        pending.settle(outcome);
      }
    }
  }

  async #decide(request: Request): Promise<Response> {
    const header = request.headers.get("authorization") ?? "";
    const gate = this.#gates.get(header.replace(/^Bearer /, ""));
    if (!gate) {
      return new Response("unauthorized", { status: 401 });
    }
    const body = DecideBody.safeParse(await request.json().catch(() => null));
    if (!body.success) {
      return Response.json({
        decision: "block",
        reason: "unreadable tool call",
      } satisfies GateDecision);
    }
    const decision = await this.#gate(gate, body.data, request.signal);
    return Response.json(decision);
  }

  async #gate(
    gate: Gate,
    call: { toolName: string; input: unknown },
    signal: AbortSignal,
  ): Promise<GateDecision> {
    for (;;) {
      const verdict = await evaluate(this.#options.policy.profileFor(gate.dir), call, {
        currentBranch: () => this.#options.currentBranch(gate.cwd),
      });
      if (verdict.action === "allow") {
        return { decision: "allow" };
      }
      // A sensitive rule ignores every grant, so a rule made sensitive stops honouring them at once.
      const granted = (r: PolicyRule) =>
        !r.sensitive &&
        (this.#alwaysGrants.has(r.id) ||
          this.#sessionGrants.get(gate.sessionId)?.has(r.id) === true);
      const rule = verdict.rules.find((r) => !granted(r));
      if (rule === undefined) {
        log.info("approval.granted_by_rule", {
          sessionId: gate.sessionId,
          rules: verdict.rules.map((r) => r.id),
        });
        return { decision: "allow" };
      }
      const scopes: ApprovalScope[] = rule.sensitive ? ["once"] : ["once", "session", "always"];
      const request: ApprovalRequest = {
        requestId: this.#options.newRequestId?.() ?? `apr-${randomBytes(8).toString("hex")}`,
        sessionId: gate.sessionId,
        tool: call.toolName,
        command: verdict.command,
        cwd: gate.cwd,
        rule: { id: rule.id, description: rule.description },
        sensitive: rule.sensitive,
        scopes,
        commandHash: commandHash({
          sessionId: gate.sessionId,
          tool: call.toolName,
          cwd: gate.cwd,
          command: verdict.command,
        }),
        requestedAt: (this.#options.now?.() ?? new Date()).toISOString(),
      };
      const outcome = await new Promise<{ outcome: ApprovalOutcome; scope?: ApprovalScope }>(
        (resolve) => {
          const settle = (outcome: ApprovalOutcome, scope?: ApprovalScope) => {
            if (!this.#pending.delete(request.requestId)) {
              return;
            }
            signal.removeEventListener("abort", onAbort);
            this.#options.emit({
              type: "approval.resolved",
              body: { requestId: request.requestId, sessionId: request.sessionId, outcome },
            });
            resolve(scope === undefined ? { outcome } : { outcome, scope });
          };
          const onAbort = () => settle("cancelled");
          this.#pending.set(request.requestId, { request, settle });
          signal.addEventListener("abort", onAbort);
          log.info("approval.requested", {
            requestId: request.requestId,
            sessionId: request.sessionId,
            rule: rule.id,
          });
          this.#options.emit({ type: "approval.requested", body: request });
          if (signal.aborted) {
            onAbort();
          }
        },
      );
      log.info("approval.resolved", { requestId: request.requestId, ...outcome });
      // The policy changed the rule while the owner looked: judge the call again, under it.
      if (outcome.outcome === "superseded") {
        continue;
      }
      if (outcome.outcome !== "approved") {
        return { decision: "block", reason: BLOCK_REASONS[outcome.outcome] };
      }
      if (outcome.scope === "session" || outcome.scope === "always") {
        this.#grant(rule, outcome.scope === "session" ? gate.sessionId : null);
      }
      return { decision: "allow" };
    }
  }

  #grant(rule: PolicyRule, sessionId: string | null): void {
    const grant: ApprovalGrant = {
      rule: { id: rule.id, description: rule.description },
      sessionId,
      grantedAt: (this.#options.now?.() ?? new Date()).toISOString(),
    };
    if (sessionId === null) {
      this.#options.grants?.addGrant({
        ruleId: rule.id,
        description: rule.description,
        grantedAt: grant.grantedAt,
      });
      this.#alwaysGrants.set(rule.id, grant);
    } else {
      const grants = this.#sessionGrants.get(sessionId) ?? new Map<string, ApprovalGrant>();
      grants.set(rule.id, grant);
      this.#sessionGrants.set(sessionId, grants);
    }
    log.info("approval.grant.added", { rule: rule.id, sessionId });
    this.#emitGrants();
  }

  #emitGrants(): void {
    this.#options.emit({ type: "approval.grants", body: { grants: this.grants() } });
  }
}
