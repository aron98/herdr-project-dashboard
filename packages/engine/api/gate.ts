/**
 * The gate every changing request passes (spec §4.6, Switching): while the
 * engine switches to another version, and during a new engine's probation
 * after a migration, they are refused with a 503 `updating`, which `board`
 * and `board-bridge` try again. It also counts the ones under way, so a
 * switch waits until none is.
 */
import { ApiError } from "./errors.ts";

/** The refusal's error code; clients retry on it. */
export const UPDATING = "updating";

export class WriteGate {
  private active = 0;
  private closed = false;

  /** Changing requests under way. */
  get inFlight(): number {
    return this.active;
  }

  /** Whether changing requests are refused now. */
  get isClosed(): boolean {
    return this.closed;
  }

  /** Refuses changing requests from now on; those under way go on. */
  close(): void {
    this.closed = true;
  }

  open(): void {
    this.closed = false;
  }

  /**
   * Lets one changing request in and returns what ends it, or throws the
   * 503. The message names no version: a bridge exchange isn't authenticated
   * yet when it gets here (§13.2).
   */
  enter(): () => void {
    if (this.closed) {
      throw new ApiError(
        503,
        UPDATING,
        "the engine is updating to another version; try again in a moment",
      );
    }
    this.active++;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.active--;
    };
  }
}
