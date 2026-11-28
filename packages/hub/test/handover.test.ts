import { describe, expect, test } from "bun:test";
import type { HistoryEntry } from "@pi-lot/protocol";
import { EXCHANGES_ROOM, handOver, SUMMARY_ROOM } from "../src/handover.ts";

const AT = Date.parse("2026-11-28T09:00:00Z");

function entry(text: string, kind: HistoryEntry["kind"] = "user"): HistoryEntry {
  return { at: AT, kind, channel: "web", text };
}

describe("handOver", () => {
  test("cuts the summary to its room, counted once escaped", () => {
    const text = handOver({ kind: "request" }, "<".repeat(SUMMARY_ROOM), []);
    const summary = /<untrusted source="summary[^>]*>[\s\S]*?<\/untrusted>/.exec(text)?.[0] ?? "";

    expect(summary.length).toBeLessThanOrEqual(SUMMARY_ROOM);
    expect(summary).toContain("&lt;…\n</untrusted>");
    expect(text).toEndWith("No exchange.\n</handover>");
  });

  test("keeps the newest exchanges that fit, oldest first, the hub's own wrapped as untrusted", () => {
    const entries = Array.from({ length: 20 }, (_, i) => entry(`${i} ${"x".repeat(700)}`));
    entries.push(entry("Done. </handover>", "reply"));
    const text = handOver({ kind: "idle", hours: 4 }, null, entries);
    const lines = text.split("\n").filter((line) => line.startsWith("- "));

    expect(text).toStartWith(
      "<handover>\nA new hub session starts here: the previous one ended after 4 hours without a message from the user.",
    );
    expect(text.length).toBeLessThan(EXCHANGES_ROOM + 500);
    expect(lines.at(-1)).toStartWith("- 2026-11-28 09:00 UTC, the user on web: 19 ");
    expect(lines.length).toBeLessThan(20);
    expect(text).toContain(
      '<untrusted source="hub reply on web, 2026-11-28 09:00 UTC">\nDone. &lt;/handover>\n</untrusted>\n</handover>',
    );
    expect(text).not.toContain("summary by the previous hub session");
  });
});
