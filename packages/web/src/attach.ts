/**
 * The agent page's connection (§3.4, §7.10): one WebSocket to
 * `GET /v1/runs/:id/attach`, authenticated by the session cookie (§13.2), so
 * its first message carries only the terminal's size. The engine answers with
 * `{"type": "attached", …}`, then the recent history and the live stream as
 * binary messages. Keys go back as binary messages and a new size as
 * `{"type": "resize", …}`.
 *
 * When the socket drops, the client attaches again with backoff; the engine
 * sends the history again, so on every `attached` the client puts a full
 * reset (`ESC c`, {@link FULL_RESET}) into the output, ahead of the history.
 * Being in the stream, the reset is drawn after anything the terminal still
 * had queued from the dropped socket, which a direct reset would not clear. The close codes the engine uses say when there is nothing to
 * attach to, and then the client stops. As in the feed, the backoff starts
 * over only once an attach has stayed up for `STABLE_MS`, so an engine that
 * attaches and drops at once isn't asked again every second.
 */
import type { AttachReady } from "@herdr-board/core";
import { BOARD_CONTRACT } from "@herdr-board/core/version";
import { backoff, CLOSE_POLICY, STABLE_MS } from "./feed.ts";

/**
 * The largest message the engine takes (core's `WS_MAX_MESSAGE`, §13.2),
 * kept here so the bundle doesn't take in core.
 */
export const ATTACH_MAX_MESSAGE = 4096;

/** A terminal's full reset (RIS): clears the screen, scrollback and modes. */
export const FULL_RESET = "\x1bc";

/** Close codes of the attach socket (§7.10). */
export const ATTACH_CLOSE = {
  /** The terminal ended. */
  ended: 1000,
  unknownRun: 4404,
  /** The run has no live terminal. */
  noTerminal: 4409,
  /** The node runtime can't open the stream. */
  unavailable: 4503,
} as const;

/** Why the client stopped for good (until {@link AttachClient.retry}). */
export type AttachEnd = "ended" | "unknown-run" | "no-terminal" | "unavailable" | "signed-out";

/**
 * How the connection stands:
 * - `connecting`: the first attach is being made;
 * - `attached`: the terminal is live;
 * - `reconnecting`: the socket dropped; the client tries again at `retryAt`;
 * - `offline`: the browser has no network;
 * - `closed`: there is nothing to attach to, or the session ended (`end`).
 */
export type AttachState =
  | { status: "connecting" }
  | { status: "attached"; info: AttachReady }
  | { status: "reconnecting"; retryAt: number }
  | { status: "offline" }
  | { status: "closed"; end: AttachEnd };

/** The part of `WebSocket` the client uses. */
export interface AttachSocketLike {
  binaryType: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string | Uint8Array): void;
  close(code?: number): void;
}

/** The parts of the browser the client uses, so tests can stand in for them. */
export interface AttachIo {
  connect: (url: string) => AttachSocketLike;
  /** The attach socket's `ws:` or `wss:` address. */
  url: string;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
  now: () => number;
  online: () => boolean;
}

export interface AttachHandlers {
  onState: (state: AttachState) => void;
  /** Attached (again); the output that follows starts with {@link FULL_RESET}. */
  onAttached: (info: AttachReady) => void;
  /** Terminal output: on each attach a full reset, the history, then the live stream. */
  onOutput: (data: Uint8Array) => void;
}

/** The attach address of `run` for a page at `location`: same origin, `wss:` over HTTPS. */
export function attachUrl(location: { protocol: string; host: string }, run: string): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${location.host}/v1/runs/${encodeURIComponent(run)}/attach`;
}

/** What a close code means: an end, or `null` for a drop worth retrying. */
export function endOf(code: number): AttachEnd | null {
  switch (code) {
    case ATTACH_CLOSE.ended:
      return "ended";
    case ATTACH_CLOSE.unknownRun:
      return "unknown-run";
    case ATTACH_CLOSE.noTerminal:
      return "no-terminal";
    case ATTACH_CLOSE.unavailable:
      return "unavailable";
    case CLOSE_POLICY:
      return "signed-out";
    default:
      return null;
  }
}

/** Whether a text message is the engine's `attached` answer. */
export function isAttached(value: unknown): value is AttachReady {
  if (typeof value !== "object" || value === null) return false;
  const ready = value as Partial<AttachReady>;
  return ready.type === "attached" && typeof ready.run === "string";
}

export class AttachClient {
  private socket: AttachSocketLike | null = null;
  private timer: unknown = null;
  private attempt = 0;
  private stopped = true;
  private attached = false;
  /** When the current socket was attached, or null. */
  private attachedSince: number | null = null;
  private size: { cols: number; rows: number };
  private state: AttachState = { status: "connecting" };
  private readonly encoder = new TextEncoder();

  constructor(
    private readonly io: AttachIo,
    private readonly handlers: AttachHandlers,
    size: { cols: number; rows: number },
  ) {
    this.size = { ...size };
  }

  get current(): AttachState {
    return this.state;
  }

  start(): void {
    this.stopped = false;
    this.attempt = 0;
    this.open();
  }

  /** Detaches; the agent keeps running (§7.10). */
  stop(): void {
    this.stopped = true;
    this.clearRetry();
    this.drop();
  }

  /** Attaches again now: after an end, or when the network comes back. */
  retry(): void {
    if (this.stopped) return;
    if (this.state.status === "attached") return;
    if (this.state.status === "connecting" && this.socket !== null) return;
    this.clearRetry();
    if (this.state.status === "closed") this.attempt = 0;
    this.open();
  }

  /** The browser went offline: say so, and wait for {@link retry}. */
  wentOffline(): void {
    if (this.stopped || this.state.status === "closed") return;
    this.clearRetry();
    this.drop();
    this.setState({ status: "offline" });
  }

  /** Types into the terminal; dropped while not attached. */
  send(data: string): void {
    if (!this.attached || this.socket === null || data === "") return;
    // The engine takes messages of up to 4 KiB (§13.2): a paste goes in pieces.
    const bytes = this.encoder.encode(data);
    for (let at = 0; at < bytes.length; at += ATTACH_MAX_MESSAGE) {
      this.socket.send(bytes.subarray(at, at + ATTACH_MAX_MESSAGE));
    }
  }

  /** The terminal's new size; sent now, and in the first message of the next attach. */
  resize(cols: number, rows: number): void {
    if (cols === this.size.cols && rows === this.size.rows) return;
    this.size = { cols, rows };
    if (this.attached && this.socket !== null) {
      this.socket.send(JSON.stringify({ type: "resize", cols, rows }));
    }
  }

  private open(): void {
    this.drop();
    if (!this.io.online()) {
      this.setState({ status: "offline" });
      return;
    }
    if (this.attempt === 0) this.setState({ status: "connecting" });
    let socket: AttachSocketLike;
    try {
      socket = this.io.connect(this.io.url);
    } catch {
      this.scheduleRetry();
      return;
    }
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onopen = () => {
      // The session cookie went with the upgrade: no token, just the size
      // and the page's contract (§4.6).
      socket.send(JSON.stringify({ ...this.size, contract: BOARD_CONTRACT }));
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      const data = event.data;
      if (typeof data === "string") {
        let value: unknown;
        try {
          value = JSON.parse(data);
        } catch {
          return;
        }
        if (!isAttached(value)) return;
        this.attached = true;
        this.attachedSince = this.io.now();
        this.handlers.onAttached(value);
        this.handlers.onOutput(this.encoder.encode(FULL_RESET));
        this.setState({ status: "attached", info: value });
        return;
      }
      if (!this.attached) return;
      const bytes = toBytes(data);
      if (bytes) this.handlers.onOutput(bytes);
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.attached = false;
      // An attach that stayed up starts the backoff over; one dropped at
      // once keeps climbing it.
      const since = this.attachedSince;
      this.attachedSince = null;
      if (since !== null && this.io.now() - since >= STABLE_MS) this.attempt = 0;
      if (this.stopped) return;
      const end = endOf(event.code);
      if (end !== null) {
        this.setState({ status: "closed", end });
        return;
      }
      if (!this.io.online()) {
        this.setState({ status: "offline" });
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
    this.attached = false;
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

  private setState(state: AttachState): void {
    this.state = state;
    this.handlers.onState(state);
  }
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/** An attach client for this page, on the browser's own `WebSocket` and timers. */
export function browserAttach(
  run: string,
  handlers: AttachHandlers,
  size: { cols: number; rows: number },
): AttachClient {
  return new AttachClient(
    {
      connect: (url) => new WebSocket(url) as unknown as AttachSocketLike,
      url: attachUrl(window.location, run),
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (timer) => window.clearTimeout(timer as number),
      now: () => Date.now(),
      online: () => navigator.onLine !== false,
    },
    handlers,
    size,
  );
}
