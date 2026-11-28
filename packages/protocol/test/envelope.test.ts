import { describe, expect, test } from "bun:test";
import { decodeEnvelope, type Envelope, encodeEnvelope, PROTOCOL_VERSION } from "../src/index.ts";

describe("envelope", () => {
  test("round-trips through encode and decode", () => {
    const envelope = {
      v: PROTOCOL_VERSION,
      id: "cmd-1",
      seq: 0,
      type: "ping",
      body: { n: 1 },
    } satisfies Envelope;
    expect(decodeEnvelope(encodeEnvelope(envelope))).toEqual({ ok: true, envelope });
  });

  test("rejects malformed JSON", () => {
    expect(decodeEnvelope("{")).toEqual({ ok: false, error: "not valid JSON" });
  });

  test("rejects another protocol version", () => {
    const result = decodeEnvelope(JSON.stringify({ v: 99, id: "x", seq: 0, type: "ping" }));
    expect(result.ok).toBe(false);
  });
});
