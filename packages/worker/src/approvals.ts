import { createHash, randomBytes } from "node:crypto";
import type {
  ApprovalAnswer,
  ApprovalOutcome,
  ApprovalRequest,
  ApprovalScope,
  WorkerEvent,
} from "@pi-lot/protocol";
import type { Server } from "bun";
import { z } from "zod";
import { log } from "./log.ts";
import { evaluate, type Policy } from "./policy.ts";

export type GateDecision = { decision: "allow" } | { decision: "block"; reason: string };

export interface ApprovalsOptions {
  policy: Policy;
  emit: (event: WorkerEvent) => void;
  currentBranch: (cwd: string) => Promise<string | null>;
  now?: () => Date;
  newRequestId?: () => string;
}

interface Gate {
  sessionId: string;
  cwd: string;
}

interface Pending {
  request: ApprovalRequest;
  settle: (outcome: ApprovalOutcome, scope?: ApprovalScope) => void;
}

const DecideBody = z.object({ toolName: z.string().min(1), input: z.unknown() });

const BLOCK_REASONS: Record<Exclude<ApprovalOutcome, "approved">, string> = {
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
  #sessionGrants = new Map<string, Set<string>>();
  #alwaysGrants = new Set<string>();

  constructor(options: ApprovalsOptions) {
    this.#options = options;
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

  register(sessionId: string, cwd: string): { url: string; token: string } {
    const token = randomBytes(32).toString("hex");
    this.#gates.set(token, { sessionId, cwd });
    return { url: this.url, token };
  }

  unregister(sessionId: string): void {
    for (const [token, gate] of this.#gates) {
      if (gate.sessionId === sessionId) {
        this.#gates.delete(token);
      }
    }
    this.#sessionGrants.delete(sessionId);
    this.#settleSession(sessionId, "interrupted");
  }

  cancelSession(sessionId: string): void {
    this.#settleSession(sessionId, "cancelled");
  }

  pending(): ApprovalRequest[] {
    return [...this.#pending.values()].map(({ request }) => request);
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
    const verdict = await evaluate(this.#options.policy, call, {
      currentBranch: () => this.#options.currentBranch(gate.cwd),
    });
    if (verdict.action === "allow") {
      return { decision: "allow" };
    }
    const { rule } = verdict;
    if (this.#alwaysGrants.has(rule.id) || this.#sessionGrants.get(gate.sessionId)?.has(rule.id)) {
      log.info("approval.granted_by_rule", { sessionId: gate.sessionId, rule: rule.id });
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
    if (outcome.outcome !== "approved") {
      return { decision: "block", reason: BLOCK_REASONS[outcome.outcome] };
    }
    if (outcome.scope === "session") {
      const grants = this.#sessionGrants.get(gate.sessionId) ?? new Set<string>();
      grants.add(rule.id);
      this.#sessionGrants.set(gate.sessionId, grants);
    } else if (outcome.scope === "always") {
      this.#alwaysGrants.add(rule.id);
    }
    return { decision: "allow" };
  }
}
