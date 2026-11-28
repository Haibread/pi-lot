// The owner's limits from `hub.yaml`: a daily budget and session limits the router enforces and
// quiet hours the hub holds notices for, both read in one time zone, with the spend per day kept as dated deltas.
import type { ClientBudget } from "@pi-lot/protocol";

export interface QuietHours {
  from: string;
  to: string;
}

// Sessions starting or running, counted per workstation and over all of them; null is no limit.
export interface SessionLimits {
  perWorkstation: number | null;
  total: number | null;
}

export interface Limits {
  timezone: string | null;
  dailyBudget: number | null;
  quietHours: QuietHours | null;
  sessions: SessionLimits;
}

export const NO_LIMITS: Limits = {
  timezone: null,
  dailyBudget: null,
  quietHours: null,
  sessions: { perWorkstation: null, total: null },
};

export interface SpendLedger {
  addSpend(at: number, amount: number): void;
  spendSince(at: number): Array<{ at: number; amount: number }>;
}

class MemoryLedger implements SpendLedger {
  #rows: Array<{ at: number; amount: number }> = [];

  addSpend(at: number, amount: number): void {
    this.#rows.push({ at, amount });
  }

  spendSince(at: number): Array<{ at: number; amount: number }> {
    return this.#rows.filter((row) => row.at >= at);
  }
}

export function isTimezone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

function localParts(at: number, timezone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(at);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return {
    day: `${get("year")}-${get("month")}-${get("day")}`,
    minute: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

function minuteOf(clock: string): number {
  const [hours = "0", minutes = "0"] = clock.split(":");
  return Number(hours) * 60 + Number(minutes);
}

// Two days back covers a whole local day whatever the zone's offset and daylight saving.
const LOOKBACK_MS = 48 * 60 * 60 * 1000;

export class Budget {
  #limits: Limits = NO_LIMITS;
  readonly #ledger: SpendLedger;
  readonly #now: () => number;

  constructor(ledger: SpendLedger = new MemoryLedger(), now: () => number = Date.now) {
    this.#ledger = ledger;
    this.#now = now;
  }

  configure(limits: Limits): void {
    this.#limits = limits;
  }

  get sessionLimits(): SessionLimits {
    return this.#limits.sessions;
  }

  record(amount: number): void {
    if (amount > 0) {
      this.#ledger.addSpend(this.#now(), amount);
    }
  }

  // Spend since local midnight in the configured zone, UTC when none is configured.
  spentToday(): number {
    const now = this.#now();
    const zone = this.#limits.timezone ?? "UTC";
    const today = localParts(now, zone).day;
    return this.#ledger
      .spendSince(now - LOOKBACK_MS)
      .filter((row) => localParts(row.at, zone).day === today)
      .reduce((total, row) => total + row.amount, 0);
  }

  // The reason a session may not start, written for the hub's LLM to relay; null when it may.
  refusal(): string | null {
    const { dailyBudget, timezone } = this.#limits;
    if (dailyBudget === null) {
      return null;
    }
    const spent = this.spentToday();
    if (spent < dailyBudget) {
      return null;
    }
    return `the daily budget of $${dailyBudget.toFixed(2)} is spent ($${spent.toFixed(2)} today): no session starts until midnight in ${timezone}, or until the owner raises budget.daily in hub.yaml and sends /reload`;
  }

  quiet(): boolean {
    const { quietHours, timezone } = this.#limits;
    if (quietHours === null || timezone === null) {
      return false;
    }
    const { minute } = localParts(this.#now(), timezone);
    const from = minuteOf(quietHours.from);
    const to = minuteOf(quietHours.to);
    return from < to ? minute >= from && minute < to : minute >= from || minute < to;
  }

  describe(): string | null {
    const { dailyBudget } = this.#limits;
    if (dailyBudget === null) {
      return null;
    }
    return `Daily budget: $${this.spentToday().toFixed(2)} of $${dailyBudget.toFixed(2)} spent today`;
  }

  status(): ClientBudget {
    const { dailyBudget, quietHours, timezone } = this.#limits;
    return {
      spent: this.spentToday(),
      daily: dailyBudget,
      quietHours: quietHours === null ? null : { on: this.quiet(), ...quietHours },
      timezone,
    };
  }
}
