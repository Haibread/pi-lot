#!/usr/bin/env bun
// Stands in for `pi --mode rpc` in tests: answers each prompt with one canned run. A prompt
// "bash: <command>" first asks the approvals gate, as the interception extension does.
import { askGate, TOKEN_VARIABLE, URL_VARIABLE } from "@pi-lot/extension";
import { jsonlRecords } from "../../src/rpc.ts";

let last: string | null = null;
let aborter = null as AbortController | null;
const write = (record: unknown) => process.stdout.write(`${JSON.stringify(record)}\n`);
const respond = (id: string, command: string, data: unknown = {}) =>
  write({ id, type: "response", command, success: true, data });

async function run(message: string) {
  write({ type: "agent_start" });
  if (message.startsWith("bash: ")) {
    aborter = new AbortController();
    const decision = await askGate(
      { url: process.env[URL_VARIABLE], token: process.env[TOKEN_VARIABLE] },
      { toolName: "bash", input: { command: message.slice("bash: ".length) } },
      aborter.signal,
    );
    last = decision.decision === "allow" ? "ran it" : `blocked: ${decision.reason}`;
  } else {
    const gate = process.env[URL_VARIABLE] ? "set" : "unset";
    last = `echo: ${message} (cwd ${process.cwd()}, args ${Bun.argv.slice(2).join(" ")}, gate ${gate}, pi ${Bun.which("pi")})`;
  }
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
    respond(command.id, "get_last_assistant_text", { text: last });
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
