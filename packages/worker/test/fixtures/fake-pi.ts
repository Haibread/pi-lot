#!/usr/bin/env bun
// Stands in for `pi --mode rpc` in tests: answers each prompt with one canned run. A prompt
// "bash: <command>" first asks the approvals gate, as the interception extension does; a
// prompt "exit-on-report" makes Pi exit when asked for the turn's result; a prompt "write: <path>" writes three lines to that file with a `write` tool call.
import { writeFileSync } from "node:fs";
import { askGate, TOKEN_VARIABLE, URL_VARIABLE } from "@pi-lot/extension";
import { jsonlRecords } from "../../src/rpc.ts";

let last: string | null = null;
let aborter = null as AbortController | null;
let calls = 0;
let exitOnReport = false;
const write = (record: unknown) => process.stdout.write(`${JSON.stringify(record)}\n`);
const respond = (id: string, command: string, data: unknown = {}) =>
  write({ id, type: "response", command, success: true, data });

function tool(toolName: string, args: Record<string, unknown>, run: () => string) {
  const toolCallId = `call-${++calls}`;
  write({ type: "tool_execution_start", toolCallId, toolName, args });
  const text = run();
  write({
    type: "tool_execution_end",
    toolCallId,
    toolName,
    result: { content: [{ type: "text", text }], details: {} },
    isError: text.startsWith("blocked"),
  });
}

async function run(message: string) {
  write({ type: "agent_start" });
  if (message.startsWith("bash: ")) {
    const command = message.slice("bash: ".length);
    aborter = new AbortController();
    const decision = await askGate(
      { url: process.env[URL_VARIABLE], token: process.env[TOKEN_VARIABLE] },
      { toolName: "bash", input: { command } },
      aborter.signal,
    );
    last = decision.decision === "allow" ? "ran it" : `blocked: ${decision.reason}`;
    tool("bash", { command }, () => last ?? "");
  } else if (message.startsWith("write: ")) {
    const path = message.slice("write: ".length);
    tool("write", { path }, () => {
      writeFileSync(path, "one\ntwo\nthree\n");
      return `Wrote 3 lines to ${path}`;
    });
    last = `wrote ${path}`;
  } else if (message === "exit-on-report") {
    exitOnReport = true;
    last = "about to die";
  } else {
    const gate = process.env[URL_VARIABLE] ? "set" : "unset";
    last = `echo: ${message} (cwd ${process.cwd()}, args ${Bun.argv.slice(2).join(" ")}, gate ${gate}, pi ${Bun.which("pi")})`;
  }
  write({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: last }] },
  });
  write({ type: "agent_settled", aborted: false });
}

for await (const line of jsonlRecords(Bun.stdin.stream())) {
  const command = JSON.parse(line) as { id: string; type: string; message?: string };
  if (command.type === "prompt") {
    respond(command.id, "prompt", { disposition: "started" });
    setTimeout(() => void run(command.message ?? ""), 5);
  } else if (command.type === "abort") {
    aborter?.abort();
    respond(command.id, "abort");
  } else if (command.type === "get_last_assistant_text") {
    if (exitOnReport) {
      process.exit(3);
    }
    respond(command.id, "get_last_assistant_text", { text: last });
  } else if (command.type === "get_session_stats") {
    respond(command.id, "get_session_stats", {
      cost: 0.01,
      contextUsage: { tokens: 41_000, contextWindow: 200_000, percent: 20.5 },
    });
  } else {
    write({
      id: command.id,
      type: "response",
      command: command.type,
      success: false,
      error: "unsupported",
    });
  }
}
