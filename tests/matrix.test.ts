import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MatrixClient, MediaTooLargeError } from "../src/matrix.ts";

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

  it("downloads media up to the size limit", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))),
    );
    const client = new MatrixClient("http://hs", pino({ level: "silent" }));
    expect(await client.downloadMedia("mxc://hs/m", 3)).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });

  it("refuses media the server declares too large without reading it", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(body, { headers: { "content-length": "5000000" } }),
      ),
    );
    const client = new MatrixClient("http://hs", pino({ level: "silent" }));
    await expect(client.downloadMedia("mxc://hs/m", 1000)).rejects.toThrow(
      MediaTooLargeError,
    );
    expect(pulled).toBeLessThanOrEqual(1);
  });

  it("stops reading media past the size limit when no length is declared", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body)),
    );
    const client = new MatrixClient("http://hs", pino({ level: "silent" }));
    await expect(client.downloadMedia("mxc://hs/m", 4096)).rejects.toThrow(
      MediaTooLargeError,
    );
    expect(pulled).toBeLessThan(10);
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
