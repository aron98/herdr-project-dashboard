/**
 * GitHub's budget (§8.5, §14.6): how much of it is left, as the answers say,
 * and until when it asks for nothing. The pull requests and the issue sync
 * share it, so both see what the other's answers said.
 */

/** Under this share of the budget, reads are spread until its reset (§8.5). */
export const LOW_BUDGET = 0.1;
/** Under this one the issue sync reads nothing, and under the next it writes nothing (§14.6). */
export const NO_SYNC_READS = 0.05;
export const NO_SYNC_WRITES = 0.02;

export interface Budget {
  remaining: number;
  limit: number;
  resetAt: number;
}

export class RateLimits {
  private readonly waits = new Map<string, number>();
  /** By account and resource (`core`, `graphql`). */
  private readonly budgets = new Map<string, Map<string, Budget>>();

  /** Reads an answer's rate-limit headers. */
  note(account: string, headers: Headers): void {
    const number = (name: string) => {
      const text = headers.get(name);
      return text === null || text === "" ? Number.NaN : Number(text);
    };
    const remaining = number("x-ratelimit-remaining");
    const limit = number("x-ratelimit-limit");
    const reset = number("x-ratelimit-reset");
    if (!Number.isFinite(remaining) || !(limit > 0) || !Number.isFinite(reset)) return;
    const key = account.toLowerCase();
    const budgets = this.budgets.get(key) ?? new Map<string, Budget>();
    budgets.set(headers.get("x-ratelimit-resource") ?? "core", {
      remaining,
      limit,
      resetAt: reset * 1000,
    });
    this.budgets.set(key, budgets);
  }

  /** GitHub asked for nothing until `until`. */
  wait(account: string, until: Date): void {
    const key = account.toLowerCase();
    this.waits.set(key, Math.max(this.waits.get(key) ?? 0, until.getTime()));
  }

  /** Until when nothing may be sent for `account`; `undefined` when something may. */
  waitUntil(account: string, now: Date): Date | undefined {
    const until = this.waits.get(account.toLowerCase());
    return until !== undefined && now.getTime() < until ? new Date(until) : undefined;
  }

  /** The scarcest budget of `account` that hasn't been reset since. */
  lowest(account: string, now: Date): Budget | undefined {
    let lowest: Budget | undefined;
    for (const budget of this.budgets.get(account.toLowerCase())?.values() ?? []) {
      if (budget.resetAt <= now.getTime()) continue;
      if (!lowest || budget.remaining / budget.limit < lowest.remaining / lowest.limit) {
        lowest = budget;
      }
    }
    return lowest;
  }

  /**
   * Until when the issue sync sends none of its writes or reads (§14.6):
   * the wait GitHub asked for, or the reset of a budget so low that what is
   * left is the pull requests' (and, for reads, the sync's writes').
   */
  syncWaits(account: string, kind: "read" | "write", now: Date): Date | undefined {
    const asked = this.waitUntil(account, now);
    if (asked) return asked;
    const budget = this.lowest(account, now);
    const least = kind === "read" ? NO_SYNC_READS : NO_SYNC_WRITES;
    return budget && budget.remaining < budget.limit * least ? new Date(budget.resetAt) : undefined;
  }
}

/** The most issues and comments made in an hour: GitHub's secondary limit (§14.6). */
export const CREATES_PER_HOUR = 500;
const HOUR_MS = 3_600_000;

/**
 * Spaces the sync's writes (§14.6): each at least a second after the last,
 * and at most {@link CREATES_PER_HOUR} that make an issue or a comment in
 * any hour, whichever project they are for.
 */
export class WritePacer {
  private last = Number.NEGATIVE_INFINITY;
  private creates: number[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly options: {
      intervalMs: number;
      createsPerHour?: number;
      now?: () => Date;
      sleep?: (ms: number) => Promise<void>;
    },
  ) {}

  private now(): number {
    return (this.options.now?.() ?? new Date()).getTime();
  }

  /** How long until another issue or comment may be made; 0 for now. */
  createWaitMs(): number {
    const now = this.now();
    this.creates = this.creates.filter((at) => now - at < HOUR_MS);
    const most = this.options.createsPerHour ?? CREATES_PER_HOUR;
    if (this.creates.length < most) return 0;
    return (this.creates[this.creates.length - most] as number) + HOUR_MS - now;
  }

  /** Waits for a write's turn. `cancelled` ends a long wait early, by throwing. */
  turn(create: boolean, cancelled?: () => void): Promise<void> {
    const turn = this.queue.then(async () => {
      const sleep = this.options.sleep ?? ((ms: number) => Bun.sleep(ms));
      for (;;) {
        cancelled?.();
        const wait = Math.max(
          this.options.intervalMs - (performance.now() - this.last),
          create ? this.createWaitMs() : 0,
        );
        if (wait <= 0) break;
        await sleep(Math.min(wait, 1000));
      }
      this.last = performance.now();
      if (create) this.creates.push(this.now());
    });
    this.queue = turn.catch(() => {});
    return turn;
  }
}
