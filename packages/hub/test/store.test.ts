import { describe, expect, test } from "bun:test";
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
