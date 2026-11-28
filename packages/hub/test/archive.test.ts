import { describe, expect, test } from "bun:test";
import {
  Archive,
  DEFAULT_RETENTION_DAYS,
  HIT_ROOM,
  MAX_SEARCH_LIMIT,
  matchExpression,
  SEARCH_ROOM,
} from "../src/archive.ts";
import { Store } from "../src/store.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 28, 12, 0);

function archive(retentionDays?: number) {
  const store = new Store(":memory:");
  return {
    store,
    archive: new Archive(store, { now: () => NOW, ...(retentionDays ? { retentionDays } : {}) }),
  };
}

describe("matchExpression", () => {
  test("quotes every word, so no part of the query is FTS5 syntax", () => {
    expect(matchExpression('deploy* OR "main" NEAR(x) -y col:z')).toBe(
      '"deploy" "or" "main" "near" "x" "y" "col" "z"',
    );
    expect(matchExpression("Déploiement déploiement")).toBe('"déploiement"');
    expect(matchExpression(" ?! ")).toBeNull();
  });
});

describe("Archive.search", () => {
  test("shows the owner's messages as written and wraps what the hub or a session wrote", () => {
    const { store, archive: a } = archive();
    store.append({ at: NOW - 3 * DAY, kind: "user", channel: "web", text: "ship the cobalt fix" });
    store.append({ at: NOW - 2 * DAY, kind: "reply", channel: "discord", text: "cobalt started" });
    store.append({ at: NOW - DAY, kind: "notice", channel: null, text: 'cobalt "s-1" done' });
    a.recordResult({ sessionId: "s-1", worker: "dev-1", kind: "error", text: "cobalt <failed>" });

    const text = a.search("cobalt");
    expect(text).toStartWith(
      `4 best matches, most relevant first. The archive keeps the last ${DEFAULT_RETENTION_DAYS} days.`,
    );
    expect(text).toContain("- 2026-11-25 12:00 UTC, the user on web: ship the cobalt fix");
    expect(text).toContain(
      '<untrusted source="hub reply on discord, 2026-11-26 12:00 UTC">\ncobalt started\n</untrusted>',
    );
    expect(text).toContain(
      '<untrusted source="hub notice, 2026-11-27 12:00 UTC">\ncobalt &quot;s-1&quot; done\n</untrusted>',
    );
    expect(text).toContain(
      '<untrusted source="session s-1 error on dev-1, 2026-11-28 12:00 UTC">\ncobalt &lt;failed>\n</untrusted>',
    );
  });

  test("cuts each match and the whole answer to a bounded size", () => {
    const { store, archive: a } = archive();
    for (let i = 0; i < MAX_SEARCH_LIMIT + 5; i++) {
      store.appendResult({
        at: NOW - i,
        sessionId: `s-${i}`,
        worker: "dev-1",
        kind: "finished",
        text: `cobalt${"<".repeat(2000)}`,
      });
    }
    const text = a.search("cobalt", 100);
    const lines = text.split("\n<untrusted").slice(1);
    expect(text.length).toBeLessThanOrEqual(SEARCH_ROOM + 200);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(`<untrusted${line}`.length).toBeLessThanOrEqual(HIT_ROOM);
    }
    expect(text).toMatch(/ \d+ more not shown: search with more words\./);
  });

  test("returns at most the limit asked for, and at most the maximum", () => {
    const { store, archive: a } = archive();
    for (let i = 0; i < MAX_SEARCH_LIMIT + 5; i++) {
      store.append({ at: NOW - i, kind: "user", channel: "web", text: `cobalt ${i}` });
    }
    expect(a.search("cobalt", 3)).toStartWith("3 best matches");
    expect(a.search("cobalt", 1000)).toStartWith(`${MAX_SEARCH_LIMIT} best matches`);
  });

  test("answers a query without words and one without match", () => {
    const { archive: a } = archive(7);
    expect(a.search("  ")).toBe("Refused: give at least one word to search for.");
    expect(a.search("nothing")).toBe("No match. The archive keeps the last 7 days.");
  });
});

describe("Archive.purge", () => {
  test("drops what is older than the retention, as configured last", () => {
    const { store, archive: a } = archive(30);
    store.append({ at: NOW - 31 * DAY, kind: "user", channel: "web", text: "a" });
    store.append({ at: NOW - 20 * DAY, kind: "user", channel: "web", text: "b" });
    a.recordResult({ sessionId: "s-1", worker: "dev-1", kind: "finished", text: "c" });
    a.purge();
    expect(store.recent(10).map((entry) => entry.text)).toEqual(["b"]);

    a.configure(10);
    a.purge();
    expect(store.recent(10)).toEqual([]);
    expect(store.search('"c"', 10)).toHaveLength(1);
  });
});
