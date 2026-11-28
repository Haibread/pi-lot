#!/usr/bin/env bun
// Stands in for `pi --mode rpc` in tests: answers prompts with one canned run.
import { jsonlRecords } from "../../src/rpc.ts";

let last: string | null = null;
const write = (record: unknown) => process.stdout.write(`${JSON.stringify(record)}\n`);

for await (const line of jsonlRecords(Bun.stdin.stream())) {
  const command = JSON.parse(line) as { id: string; type: string; message?: string };
  if (command.type === "prompt") {
    write({
      id: command.id,
      type: "response",
      command: "prompt",
      success: true,
      data: { disposition: "started" },
    });
    last = `echo: ${command.message} (cwd ${process.cwd()}, args ${Bun.argv.slice(2).join(" ")})`;
    setTimeout(() => {
      write({ type: "agent_start" });
      write({ type: "agent_settled", aborted: false });
    }, 5);
  } else if (command.type === "get_last_assistant_text") {
    write({
      id: command.id,
      type: "response",
      command: "get_last_assistant_text",
      success: true,
      data: { text: last },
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
