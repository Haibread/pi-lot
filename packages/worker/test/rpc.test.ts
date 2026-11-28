import { describe, expect, test } from "bun:test";
import { jsonlRecords, PiRpc } from "../src/rpc.ts";

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<string[]> {
  const records: string[] = [];
  for await (const record of jsonlRecords(stream)) {
    records.push(record);
  }
  return records;
}

describe("jsonlRecords", () => {
  test("joins records split across chunks", async () => {
    expect(await collect(streamOf('{"a":', '1}\n{"b"', ":2}\n"))).toEqual(['{"a":1}', '{"b":2}']);
  });

  test("keeps U+2028 and U+2029 inside a record", async () => {
    const record = JSON.stringify({ text: "line para end" });
    expect(await collect(streamOf(`${record}\n`))).toEqual([record]);
  });

  test("accepts CRLF and a last record without a newline", async () => {
    expect(await collect(streamOf('{"a":1}\r\n{"b":2}'))).toEqual(['{"a":1}', '{"b":2}']);
  });
});

const pi = Bun.which("pi");

describe.skipIf(pi === null)("PiRpc against the pinned pi", () => {
  test("answers get_state and stops when stdin closes", async () => {
    const rpc = PiRpc.start({
      bin: pi ?? "pi",
      cwd: process.cwd(),
      args: ["--no-session", "--offline", "--no-extensions", "--no-skills"],
    });
    const response = await rpc.command({ type: "get_state" });
    expect(response).toMatchObject({ type: "response", command: "get_state", success: true });
    await rpc.stop();
    expect(await rpc.exited).toBe(0);
  }, 30_000);
});
