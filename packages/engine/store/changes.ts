/**
 * The change log behind the change feed (§13.1): every change the engine makes
 * or sees gets a sequence number, and clients follow it with a cursor. The log
 * lives in memory and keeps the latest {@link DEFAULT_CHANGE_LOG_CAPACITY}
 * changes; a client whose cursor is older, or from an earlier start of the
 * engine, is told to reload (`reset`).
 */
import { randomBytes } from "node:crypto";

/** What changed. Views reload the thing named; more kinds come with later milestones. */
export type ChangeSubject = { kind: "ticket"; project: string; key: string };

export type Change = ChangeSubject & {
  /** Position in the log, from 1. */
  seq: number;
  /** When the change was recorded, ISO 8601. */
  at: string;
};

/** One answer of the feed: the changes after a cursor, and the cursor to ask with next. */
export interface ChangeBatch {
  cursor: string;
  changes: Change[];
  /**
   * The changes after the given cursor are no longer known (the engine
   * restarted, or the client fell too far behind): reload everything.
   */
  reset: boolean;
}

export class InvalidCursorError extends Error {
  constructor(readonly cursor: string) {
    super(`not a change feed cursor: ${cursor}`);
    this.name = "InvalidCursorError";
  }
}

export const DEFAULT_CHANGE_LOG_CAPACITY = 1000;

export type ChangeListener = (change: Change) => void;

export class ChangeLog {
  /** Identifies this start of the engine, so cursors from an earlier one are recognised. */
  readonly epoch: string = randomBytes(6).toString("hex");
  private readonly entries: Change[] = [];
  private seq = 0;
  private readonly listeners = new Set<ChangeListener>();

  constructor(
    private readonly capacity: number = DEFAULT_CHANGE_LOG_CAPACITY,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error(`the change log's capacity must be a positive integer: ${capacity}`);
    }
  }

  /** The cursor for "now": asking with it returns only later changes. */
  cursor(): string {
    return `${this.epoch}.${this.seq}`;
  }

  /** The cursor just after `change`: asking with it returns the changes after it. */
  cursorAfter(change: Change): string {
    return `${this.epoch}.${change.seq}`;
  }

  /** Records a change and tells every listener. */
  record(subject: ChangeSubject): Change {
    this.seq += 1;
    const change: Change = { ...subject, seq: this.seq, at: this.now().toISOString() };
    this.entries.push(change);
    if (this.entries.length > this.capacity) this.entries.shift();
    for (const listener of [...this.listeners]) {
      try {
        listener(change);
      } catch (error) {
        console.error("change listener failed:", error);
      }
    }
    return change;
  }

  /**
   * The changes after `since`. Without a cursor, none: the answer only gives
   * the current cursor. Throws {@link InvalidCursorError} for a malformed one.
   */
  since(since: string | undefined): ChangeBatch {
    const cursor = this.cursor();
    if (since === undefined) return { cursor, changes: [], reset: false };
    const parsed = parseCursor(since);
    const oldest = this.entries[0]?.seq ?? this.seq + 1;
    // Changes are lost if the cursor is from another start, ahead of the log,
    // or older than the oldest change kept (seq `oldest - 1` still sees them all).
    if (parsed.epoch !== this.epoch || parsed.seq > this.seq || parsed.seq < oldest - 1) {
      return { cursor, changes: [], reset: true };
    }
    return { cursor, changes: this.entries.filter((c) => c.seq > parsed.seq), reset: false };
  }

  /**
   * Like {@link since}, but if there are no changes yet, waits for one, up to
   * `timeoutMs` or until `signal` aborts; then answers with what there is.
   */
  wait(
    since: string | undefined,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<ChangeBatch> {
    const first = this.since(since);
    if (first.changes.length > 0 || first.reset || since === undefined) {
      return Promise.resolve(first);
    }
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        unsubscribe();
        options.signal?.removeEventListener("abort", done);
        resolve(this.since(since));
      };
      const timer = setTimeout(done, options.timeoutMs);
      const unsubscribe = this.subscribe(done);
      if (options.signal?.aborted) done();
      else options.signal?.addEventListener("abort", done, { once: true });
    });
  }

  /** Calls `listener` with every change from now on. Returns the function that stops it. */
  subscribe(listener: ChangeListener): () => void {
    const entry: ChangeListener = (change) => listener(change);
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  /** How many listeners there are; for tests. */
  get listenerCount(): number {
    return this.listeners.size;
  }
}

function parseCursor(cursor: string): { epoch: string; seq: number } {
  const match = /^([0-9a-f]{12})\.(0|[1-9][0-9]{0,15})$/.exec(cursor);
  if (!match) throw new InvalidCursorError(cursor);
  return { epoch: match[1] as string, seq: Number(match[2]) };
}
