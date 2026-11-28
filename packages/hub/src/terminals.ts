import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { log } from "./log.ts";
import type { Store, TerminalRecord } from "./store.ts";

// A terminal token is a random secret the owner creates from the web interface. The hub keeps
// its hash only; the token is shown once, when it is created.
export const TOKEN_PREFIX = "pilot_t_";
export const MAX_TERMINALS = 20;

export const TerminalName = z
  .string()
  .trim()
  .min(1, "Name the terminal.")
  .max(64, "A terminal name is at most 64 characters.")
  .regex(/^[^\p{Cc}]+$/u, "A terminal name is one line of text.");

export type CreateResult =
  | { ok: true; terminal: TerminalRecord; token: string }
  | { ok: false; error: string };

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

// The token of an `Authorization: Bearer <token>` header, or null.
export function bearerToken(header: string | null): string | null {
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(header?.trim() ?? "");
  return match?.[1] ?? null;
}

export class Terminals {
  readonly #store: Store;
  readonly #now: () => number;
  readonly #revoked = new Set<(id: string) => void>();

  constructor(options: { store: Store; now?: () => number }) {
    this.#store = options.store;
    this.#now = options.now ?? Date.now;
  }

  list(): TerminalRecord[] {
    return this.#store.terminals();
  }

  // Why a terminal named so cannot be created now, or null.
  refusal(name: string): string | null {
    const parsed = TerminalName.safeParse(name);
    if (!parsed.success) {
      return parsed.error.issues[0]?.message ?? "Unreadable name.";
    }
    return this.#store.terminals().length >= MAX_TERMINALS
      ? `At most ${MAX_TERMINALS} terminals: revoke one first.`
      : null;
  }

  // The token is bound to the passkey that confirmed its creation: removing that passkey
  // revokes it.
  create(name: string, passkeyId: string): CreateResult {
    const refused = this.refusal(name);
    if (refused !== null) {
      return { ok: false, error: refused };
    }
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const terminal: TerminalRecord = {
      id: crypto.randomUUID(),
      name: name.trim(),
      createdAt: this.#now(),
      lastUsedAt: null,
    };
    this.#store.addTerminal({ ...terminal, tokenHash: hash(token), passkeyId });
    log.info("terminal.created", { terminal: terminal.id, name: terminal.name });
    return { ok: true, terminal, token };
  }

  // The terminal an Authorization header's token belongs to, recorded as used now.
  authenticate(header: string | null): TerminalRecord | null {
    const token = bearerToken(header);
    if (token === null || !token.startsWith(TOKEN_PREFIX)) {
      return null;
    }
    return this.#store.useTerminal(hash(token), this.#now());
  }

  known(id: string): boolean {
    return this.#store.terminals().some((terminal) => terminal.id === id);
  }

  revoke(id: string): boolean {
    if (!this.#store.removeTerminal(id)) {
      return false;
    }
    log.info("terminal.revoked", { terminal: id });
    for (const listener of this.#revoked) {
      listener(id);
    }
    return true;
  }

  // Called once a terminal's token is revoked, so its connections can be closed.
  onRevoked(listener: (id: string) => void): void {
    this.#revoked.add(listener);
  }
}
