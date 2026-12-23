/**
 * Waiting out an engine update (spec §4.6, Switching): while the engine
 * switches to another version it refuses what would change something with a
 * 503 `updating`, and is then gone for a moment. A request that got that
 * answer is tried again for up to {@link UPDATING_RETRY_MS}, counted from
 * the first such answer, also while the engine can't be reached; one that
 * never got it fails as ever. A change is only tried again when the engine
 * can't have taken it.
 */

/** Longer than the switch, the new engine's probation and a rollback together. */
export const UPDATING_RETRY_MS = 10 * 60_000;
export const UPDATING_POLL_MS = 2_000;

export interface UpdatingTimes {
  retryMs?: number;
  pollMs?: number;
}

/**
 * The errors of `fetch` that only come up before anything is sent: a refused
 * connection, and a host name that isn't found. After any other (a reset, a
 * timeout) the other side may have taken the request. So may it after an
 * unreachable network or host (`ENETUNREACH`, `EHOSTUNREACH`), which the
 * system also reports on a connection that was open already. The `board` CLI
 * has the same list (`packages/cli/client.ts`).
 */
const NOT_SENT = new Set(["ECONNREFUSED", "ConnectionRefused", "ENOTFOUND", "EAI_AGAIN"]);

export function neverSent(error: unknown): boolean {
  return NOT_SENT.has(String((error as { code?: unknown } | null)?.code));
}

/** Added to the error of a change that may have been taken without an answer. */
export const MAY_BE_DONE = "it may have been done: check before you run it again";

/** How one try went: the engine is updating, can't be reached, or answered. */
export type TryResult = "updating" | "unreachable" | "answered";

export class UpdatingWait {
  private until: number | undefined;

  constructor(private readonly times: UpdatingTimes = {}) {}

  /** Whether to try again after a try that went like this; waits a moment first if so. */
  async again(result: TryResult): Promise<boolean> {
    if (result === "answered") return false;
    if (result === "updating") {
      this.until ??= performance.now() + (this.times.retryMs ?? UPDATING_RETRY_MS);
    }
    if (this.until === undefined || performance.now() >= this.until) return false;
    await Bun.sleep(this.times.pollMs ?? UPDATING_POLL_MS);
    return true;
  }
}
