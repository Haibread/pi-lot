import { describe, expect, test } from "bun:test";
import { Store } from "../src/store.ts";
import { bearerToken, MAX_TERMINALS, Terminals, TOKEN_PREFIX } from "../src/terminals.ts";

function setup() {
  const store = new Store(":memory:");
  let now = 1000;
  const terminals = new Terminals({ store, now: () => now });
  return { store, terminals, tick: (ms: number) => (now += ms) };
}

describe("terminal tokens", () => {
  test("a created token authenticates its terminal, and only its hash is kept", () => {
    const { store, terminals, tick } = setup();
    const created = terminals.create("  laptop ", "pk-1");
    if (!created.ok) {
      throw new Error(created.error);
    }
    expect(created.token).toStartWith(TOKEN_PREFIX);
    expect(created.terminal).toMatchObject({ name: "laptop", createdAt: 1000, lastUsedAt: null });
    expect(JSON.stringify(store.terminals())).not.toContain(created.token);
    tick(5);
    expect(terminals.authenticate(`Bearer ${created.token}`)).toMatchObject({
      id: created.terminal.id,
      lastUsedAt: 1005,
    });
    expect(terminals.authenticate(created.token)).toBeNull();
    expect(terminals.authenticate(`Bearer ${created.token}x`)).toBeNull();
    expect(terminals.authenticate(null)).toBeNull();
  });

  test("refuses an empty, multi-line or overlong name, and more than the limit", () => {
    const { terminals } = setup();
    expect(terminals.create(" ", "pk-1")).toMatchObject({ ok: false });
    expect(terminals.create("a\nb", "pk-1")).toMatchObject({ ok: false });
    expect(terminals.create("x".repeat(65), "pk-1")).toMatchObject({ ok: false });
    for (let i = 0; i < MAX_TERMINALS; i++) {
      expect(terminals.create(`t${i}`, "pk-1").ok).toBe(true);
    }
    expect(terminals.create("one more", "pk-1")).toMatchObject({ ok: false });
    expect(terminals.refusal("one more")).toContain("At most");
  });

  test("a revoked token stops authenticating, and its listeners hear of it once", () => {
    const { terminals } = setup();
    const created = terminals.create("laptop", "pk-1");
    if (!created.ok) {
      throw new Error(created.error);
    }
    const revoked: string[] = [];
    terminals.onRevoked((id) => revoked.push(id));
    expect(terminals.revoke(created.terminal.id)).toBe(true);
    expect(terminals.revoke(created.terminal.id)).toBe(false);
    expect(revoked).toEqual([created.terminal.id]);
    expect(terminals.authenticate(`Bearer ${created.token}`)).toBeNull();
    expect(terminals.list()).toEqual([]);
    expect(terminals.known(created.terminal.id)).toBe(false);
  });

  test("reads a bearer token and nothing else", () => {
    expect(bearerToken("Bearer abc_-1")).toBe("abc_-1");
    expect(bearerToken("Basic abc")).toBeNull();
    expect(bearerToken("Bearer a b")).toBeNull();
    expect(bearerToken(null)).toBeNull();
  });
});
