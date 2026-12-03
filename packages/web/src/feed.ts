/**
 * The change feed in the browser (§3.4, §13.1): one WebSocket to
 * `/v1/events/ws`, authenticated by the session cookie (§13.2), so its first
 * message carries only the cursor to resume from. Every page reloads what it
 * shows when the feed reports a change. When the socket drops, the feed
 * reconnects with backoff and resumes from its cursor; a `reset` (the engine
 * restarted, or the page fell behind) or a reconnect counts as a change, so
 * nothing missed stays stale.
 */
import type { ChangeBatch } from "@herdr-board/core";

export const FEED_PATH = "/v1/events/ws";

/** The engine closes a socket whose session ended with this code (§13.2). */
export const CLOSE_POLICY = 1008;

/** Reconnect delays in ms, the last one repeated. */
export const BACKOFF_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

/**
 * How the feed stands:
 * - `connecting`: the first connection is being made;
 * - `live`: connected and following;
 * - `reconnecting`: the connection dropped and the feed is waiting to try again;
 * - `offline`: the browser has no network (§3.4: the page says so);
 * - `ended`: the session ended; the page has to sign in again.
 */
export type FeedStatus = "connecting" | "live" | "reconnecting" | "offline" | "ended";

export interface FeedState {
  status: FeedStatus;
  /** When the next attempt is due (ms since the epoch), while `reconnecting`. */
  retryAt: number | null;
}

/** The parts of the browser the feed uses, so tests can stand in for them. */
export interface FeedIo {
  /** Opens a socket to the feed. */
  connect: (url: string) => SocketLike;
  /** The feed's `ws:` or `wss:` address. */
  url: string;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  now: () => number;
  /** Whether the browser says it is online. */
  online: () => boolean;
}

/** The part of `WebSocket` the feed uses. */
export interface SocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number): void;
}

export interface FeedHandlers {
  /** Something changed: reload. */
  onChange: (batch: ChangeBatch | null) => void;
  onState: (state: FeedState) => void;
}

/** The feed address for a page at `location`: same origin, `wss:` over HTTPS. */
export function feedUrl(location: { protocol: string; host: string }): string {
  return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${FEED_PATH}`;
}

/** The backoff before attempt `n` (0-based) after a drop. */
export function backoff(attempt: number): number {
  return BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)] as number;
}

/** Whether a message is a change batch. */
export function isBatch(value: unknown): value is ChangeBatch {
  if (typeof value !== "object" || value === null) return false;
  const batch = value as Partial<ChangeBatch>;
  return (
    typeof batch.cursor === "string" &&
    Array.isArray(batch.changes) &&
    typeof batch.reset === "boolean"
  );
}

export class LiveFeed {
  private socket: SocketLike | null = null;
  private timer: unknown = null;
  private cursor: string | null = null;
  private attempt = 0;
  /** Whether a connection has delivered its first batch before. */
  private everLive = false;
  private stopped = false;
  private state: FeedState = { status: "connecting", retryAt: null };

  constructor(
    private readonly io: FeedIo,
    private readonly handlers: FeedHandlers,
  ) {}

  get current(): FeedState {
    return this.state;
  }

  start(): void {
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    this.clearRetry();
    this.drop();
  }

  /**
   * Starts over after `ended`, once the page knows its session is still
   * good; with backoff, so an engine that keeps refusing isn't asked in a loop.
   */
  restart(): void {
    if (this.stopped || this.state.status !== "ended") return;
    this.scheduleRetry();
  }

  /** Tries again now, as when the network comes back or the person asks. */
  retry(): void {
    if (this.stopped || this.state.status === "live" || this.state.status === "ended") return;
    if (this.socket !== null && this.state.status === "connecting") return;
    this.clearRetry();
    this.open();
  }

  /** The browser went offline: say so, and wait for {@link retry}. */
  wentOffline(): void {
    if (this.stopped || this.state.status === "ended") return;
    this.clearRetry();
    this.drop();
    this.setState({ status: "offline", retryAt: null });
  }

  private open(): void {
    this.drop();
    if (!this.io.online()) {
      this.setState({ status: "offline", retryAt: null });
      return;
    }
    const dropped = this.everLive || this.attempt > 0;
    this.setState({ status: dropped ? "reconnecting" : "connecting", retryAt: null });
    let socket: SocketLike;
    try {
      socket = this.io.connect(this.io.url);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.socket = socket;
    let first = true;
    socket.onopen = () => {
      socket.send(JSON.stringify(this.cursor === null ? {} : { since: this.cursor }));
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      let batch: unknown;
      try {
        batch = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!isBatch(batch)) return;
      this.cursor = batch.cursor;
      // After a drop, or a first connection that failed, the page may be stale.
      const reconnected = first && (this.everLive || this.attempt > 0);
      if (first) {
        first = false;
        this.attempt = 0;
        this.everLive = true;
        this.setState({ status: "live", retryAt: null });
      }
      if (reconnected || batch.reset || batch.changes.length > 0) this.handlers.onChange(batch);
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.stopped) return;
      if (event.code === CLOSE_POLICY) {
        this.setState({ status: "ended", retryAt: null });
        return;
      }
      if (!this.io.online()) {
        this.setState({ status: "offline", retryAt: null });
        return;
      }
      this.scheduleRetry();
    };
    socket.onerror = () => {
      // A close follows; it decides what happens next.
    };
  }

  private scheduleRetry(): void {
    const delay = backoff(this.attempt);
    this.attempt += 1;
    this.setState({ status: "reconnecting", retryAt: this.io.now() + delay });
    this.timer = this.io.setTimer(() => {
      this.timer = null;
      this.open();
    }, delay);
  }

  private clearRetry(): void {
    if (this.timer !== null) this.io.clearTimer(this.timer);
    this.timer = null;
  }

  private drop(): void {
    const socket = this.socket;
    this.socket = null;
    if (socket === null) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  }

  private setState(state: FeedState): void {
    if (state.status === this.state.status && state.retryAt === this.state.retryAt) return;
    this.state = state;
    this.handlers.onState(state);
  }
}

/** A feed for this page, on the browser's own `WebSocket` and timers. */
export function browserFeed(handlers: FeedHandlers): LiveFeed {
  return new LiveFeed(
    {
      connect: (url) => new WebSocket(url) as unknown as SocketLike,
      url: feedUrl(window.location),
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (timer) => window.clearTimeout(timer as number),
      now: () => Date.now(),
      online: () => navigator.onLine !== false,
    },
    handlers,
  );
}
