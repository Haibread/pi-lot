import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";

describe("conversation history", () => {
  const entry = (at: number, text: string) => ({
    at,
    kind: "user" as const,
    channel: "web",
    text,
  });

  test("returns the last entries oldest first", () => {
    const store = new Store(":memory:");
    for (const [at, text] of [
      [10, "a"],
      [20, "b"],
      [30, "c"],
    ] as const) {
      store.append(entry(at, text));
    }
    expect(store.recent(2).map((e) => e.text)).toEqual(["b", "c"]);
    expect(store.recent(10).map((e) => e.text)).toEqual(["a", "b", "c"]);
  });

  test("returns the entries of a time range, end excluded", () => {
    const store = new Store(":memory:");
    store.append(entry(10, "a"));
    store.append({ at: 20, kind: "notice", channel: null, text: "b" });
    store.append(entry(30, "c"));
    expect(store.between(10, 30)).toEqual([
      entry(10, "a"),
      { at: 20, kind: "notice", channel: null, text: "b" },
    ]);
  });
});

describe("archive", () => {
  const result = (at: number, text: string) => ({
    at,
    sessionId: "s-1",
    worker: "dev-1",
    kind: "finished" as const,
    text,
  });

  test("finds messages and results by their words, accents folded, best match first", () => {
    const store = new Store(":memory:");
    store.append({ at: 10, kind: "user", channel: "web", text: "Le déploiement a échoué" });
    store.append({ at: 20, kind: "reply", channel: "web", text: "Nothing about it" });
    store.appendResult(result(30, "deploiement deploiement: the script is fixed"));
    expect(store.search('"deploiement"', 10)).toEqual([
      {
        source: "result",
        at: 30,
        kind: "finished",
        sessionId: "s-1",
        worker: "dev-1",
        text: "deploiement deploiement: the script is fixed",
      },
      { source: "message", at: 10, kind: "user", channel: "web", text: "Le déploiement a échoué" },
    ]);
    expect(store.search('"deploiement"', 1)).toHaveLength(1);
    expect(store.search('"absent"', 10)).toEqual([]);
  });

  test("returns a snippet around the words of a long text", () => {
    const store = new Store(":memory:");
    store.appendResult(result(10, `${"filler ".repeat(500)}needle ${"filler ".repeat(500)}`));
    const [hit] = store.search('"needle"', 10);
    expect(hit?.text).toContain("needle");
    expect(hit?.text.length).toBeLessThan(500);
  });

  test("purges what is older than a time, from the tables and the index", () => {
    const store = new Store(":memory:");
    store.append({ at: 10, kind: "user", channel: "web", text: "old cobalt" });
    store.appendResult(result(15, "old cobalt result"));
    store.append({ at: 20, kind: "user", channel: "web", text: "new cobalt" });
    expect(store.purgeBefore(20)).toEqual({ messages: 1, results: 1 });
    expect(store.search('"cobalt"', 10).map((hit) => hit.text)).toEqual(["new cobalt"]);
    expect(store.recent(10).map((entry) => entry.text)).toEqual(["new cobalt"]);
  });

  test("indexes the messages kept before the archive existed", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-lot-store-"));
    const path = join(dir, "hub.db");
    new Store(path).close();
    const db = new Database(path);
    db.run(`DROP TRIGGER messages_fts_insert; DROP TRIGGER messages_fts_delete;
            DROP TRIGGER results_fts_insert; DROP TRIGGER results_fts_delete;
            DROP TABLE messages_fts; DROP TABLE results_fts; DROP TABLE results;
            PRAGMA user_version = 6;`);
    db.run(
      "INSERT INTO messages (at, kind, channel, text) VALUES (10, 'user', 'web', 'kept cobalt')",
    );
    db.close();
    const store = new Store(path);
    expect(store.search('"cobalt"', 10).map((hit) => hit.text)).toEqual(["kept cobalt"]);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
