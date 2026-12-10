import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MatrixClient } from "../src/matrix.ts";

function reply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("MatrixClient", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("waits and retries when rate limited", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        reply(429, { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 10 }),
      )
      .mockResolvedValueOnce(reply(200, { event_id: "$sent" }));
    vi.stubGlobal("fetch", fetch);
    const client = new MatrixClient("http://hs", pino({ level: "silent" }));
    expect(await client.sendText("!room", "hi")).toBe("$sent");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("gives up after repeated rate limits", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () =>
        reply(429, { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 1 }),
      );
    vi.stubGlobal("fetch", fetch);
    const client = new MatrixClient("http://hs", pino({ level: "silent" }));
    await expect(client.sendText("!room", "hi")).rejects.toThrow("429");
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("pages back to the token and returns the events oldest first", async () => {
    const event = (id: string) => ({
      type: "m.room.message",
      sender: "@a",
      event_id: id,
      content: {},
    });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        reply(200, { chunk: [event("$3"), event("$2")], end: "t2" }),
      )
      .mockResolvedValueOnce(reply(200, { chunk: [event("$1")] }));
    vi.stubGlobal("fetch", fetch);
    const client = new MatrixClient("http://hs", pino({ level: "silent" }));
    const events = await client.getEventsBetween("!room", "p1", "s0");
    expect(events.map((e) => e.event_id)).toEqual(["$1", "$2", "$3"]);
    const urls = fetch.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls[0].searchParams.get("from")).toBe("p1");
    expect(urls[0].searchParams.get("to")).toBe("s0");
    expect(urls[0].searchParams.get("dir")).toBe("b");
    expect(urls[1].searchParams.get("from")).toBe("t2");
  });
});
