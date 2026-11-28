// Loaded into every Pi session the worker starts: sends each tool call to the worker's
// local approvals endpoint and blocks it unless the worker allows it. It imports nothing
// but Pi's own types, because Pi loads it from source in the session's process.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const URL_VARIABLE = "PI_LOT_APPROVAL_URL";
export const TOKEN_VARIABLE = "PI_LOT_APPROVAL_TOKEN";

type GateDecision = { decision: "allow" } | { decision: "block"; reason: string };

export interface GateOptions {
  url: string | undefined;
  token: string | undefined;
  fetch?: typeof fetch;
}

export async function askGate(
  options: GateOptions,
  call: { toolName: string; input: unknown },
  signal: AbortSignal | undefined,
): Promise<GateDecision> {
  if (!options.url || !options.token) {
    return { decision: "block", reason: "pi-lot: no approvals endpoint is configured." };
  }
  try {
    const response = await (options.fetch ?? fetch)(`${options.url}/decide`, {
      method: "POST",
      headers: { Authorization: `Bearer ${options.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(call),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      return {
        decision: "block",
        reason: `pi-lot: the approvals endpoint answered ${response.status}.`,
      };
    }
    const decision = (await response.json()) as Partial<GateDecision>;
    if (decision.decision === "allow") {
      return { decision: "allow" };
    }
    const reason =
      decision.decision === "block" && typeof decision.reason === "string"
        ? decision.reason
        : "pi-lot: unreadable decision.";
    return { decision: "block", reason };
  } catch {
    return {
      decision: "block",
      reason: signal?.aborted
        ? "pi-lot: the tool call was aborted while waiting for approval."
        : "pi-lot: the approvals endpoint is unreachable.",
    };
  }
}

export default function piLotApprovals(pi: ExtensionAPI): void {
  const options: GateOptions = {
    url: process.env[URL_VARIABLE],
    token: process.env[TOKEN_VARIABLE],
  };
  pi.on("tool_call", async (event, ctx) => {
    const decision = await askGate(
      options,
      { toolName: event.toolName, input: event.input },
      ctx.signal,
    );
    if (decision.decision === "block") {
      return { block: true, reason: decision.reason };
    }
    return undefined;
  });
}
