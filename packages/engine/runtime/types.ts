/**
 * The node runtime (§4.4): the only way the engine runs programs and talks to
 * terminals on its nodes. The rest of the engine is written against nodes
 * (their names in the global config, §4.3) and terminal addresses, never
 * against `hc` command lines. herdr-core is the one implementation
 * ({@link HcRuntime}); tests use fakes.
 */

/**
 * A terminal's address as herdr-core gives it: `t7` on the control node,
 * `gpu-box/t7` on a worker (the machine's name in `hc machine ls`).
 */
export type TerminalAddress = string;

/** A program's own report of what it's doing (OSC 7501), words untranslated. */
export interface TerminalStatus {
  /** `idle`, `working`, `done`, `blocked` or `error`. */
  state: string;
  app?: string;
  /** `permission`, `question` or `auth`, when blocked and the program said. */
  kind?: string;
  msg?: string;
  /** 0 to 100, when the program said. */
  progress?: number;
}

/** What runs in a terminal's foreground right now. */
export interface TerminalForeground {
  pid: number;
  name: string;
  argv: string[];
  cwd: string;
}

/** One terminal, live or finished. */
export interface TerminalInfo {
  address: TerminalAddress;
  /** The configured node it runs on; `undefined` for a machine no node names. */
  node: string | undefined;
  /** The herdr-core machine; `undefined` for the control node itself. */
  machine: string | undefined;
  name: string | null;
  labels: Record<string, string>;
  argv: string[];
  cwd: string;
  state: "live" | "finished";
  status: TerminalStatus | null;
  /** Goes up each time the status leaves `working`. */
  turn: number;
  /** The terminal that started it; runs never have one (D22). */
  parent: string | null;
  pid: number | null;
  exitCode: number | null;
  signal: number | null;
  /** Why the program ended: `exited`, `killed`, `holder_lost`, … */
  reason: string | null;
  /** Milliseconds since the epoch. */
  createdMs: number;
  finishedMs: number | null;
}

/** The result of {@link NodeRuntime.exec}. A nonzero exit is a result, not an error. */
export interface ExecResult {
  /** The exit code; `null` when a signal ended it. */
  code: number | null;
  signal: number | null;
  stdout: string;
  stderr: string;
  /** It ran out of time and was ended; the output is what came so far. */
  timedOut: boolean;
  /** It wrote more than herdr-core keeps (8 MB stdout, 1 MB stderr). */
  truncated: boolean;
  ms: number;
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Seconds before it is ended (herdr-core: default 60, at most 600). */
  timeoutSeconds?: number;
}

export interface StartOptions {
  cwd?: string;
  labels?: Record<string, string>;
  env?: Record<string, string>;
  /** Unique among live terminals: 1 to 32 of `a-z 0-9 - _`. */
  name?: string;
}

export interface SendOptions {
  /** Type even if the program is blocked; it may answer its dialog. */
  force?: boolean;
}

export interface SendResult {
  /** The turn when the text went in. */
  turn: number;
  /** The program's status word then; `null` if it never said. */
  status: string | null;
  /** Whether it went `working` within a few seconds; `null` if it doesn't report status. */
  started: boolean | null;
}

export interface ReadResult {
  text: string;
  /** False when part of what was asked for may be missing. */
  complete: boolean;
}

/** A machine the control node's herdr-core has added, and its line now. */
export interface MachineState {
  name: string;
  /** `connecting`, `connected`, `needs_login` or `unreachable`. */
  state: string;
  /** Why it isn't connected, when herdr-core says. */
  why: string | null;
  /** How it is reached: an SSH target, or a command (`via`). */
  target: string;
  via: boolean;
  host: string;
  version: string;
}

// ── Events (§7.8, spike S3) ───────────────────────────────────────────────────

interface EventBase {
  /** herdr-core's sequence number; increases with every change. */
  seq: number;
  terminal: TerminalAddress;
  /** The configured node the terminal runs on, if any names its machine. */
  node: string | undefined;
}

/**
 * One run of the control node's herdr-core process. `seq` counts within one
 * process only: a restart (`hc update`, `hc server restart`, a reboot) may
 * start it again from a low number.
 */
export interface CoreEpoch {
  /** herdr-core's permanent id (it survives restarts). */
  id: string;
  /** The core process. */
  pid: number;
  /** When the process started, ms since the epoch (from its uptime; ±1 s). */
  startedMs: number;
}

/** Where a subscriber left off: a `seq` of one herdr-core process. */
export interface EventCursor {
  epoch: CoreEpoch;
  seq: number;
}

/**
 * A change to one terminal. `snapshot` is the full state of the matching
 * terminals: first on subscribing, again after herdr-core dropped events for
 * a slow subscriber (`missed`). After a snapshot, reconcile from it.
 */
export type RuntimeEvent =
  | {
      type: "snapshot";
      seq: number;
      terminals: TerminalInfo[];
      /**
       * The subscriber's cursor (`EventFilter.cursor`) belongs to another
       * herdr-core process than this snapshot's, or lies ahead of it:
       * herdr-core restarted, and changes in between are lost.
       */
      restarted: boolean;
    }
  | (EventBase & { type: "created"; info: TerminalInfo })
  | (EventBase & { type: "status"; status: TerminalStatus | null })
  | (EventBase & { type: "turn"; turn: number; state: string })
  | (EventBase & { type: "labels"; labels: Record<string, string> })
  | (EventBase & { type: "foreground"; foreground: TerminalForeground | null })
  | (EventBase & {
      type: "finished";
      exitCode: number | null;
      signal: number | null;
      reason: string | null;
      finishedMs: number | null;
    })
  /** Event types the engine doesn't act on (`lost`, `restarted`, `removed`, `title`, …). */
  | (EventBase & { type: "other"; kind: string; data: unknown });

export interface EventFilter {
  /** Only terminals carrying all of these labels. */
  labels?: Record<string, string>;
  /**
   * Where a previous stream left off ({@link EventStream.cursor}). herdr-core
   * doesn't replay events: every subscription starts with a snapshot, and
   * only events after the snapshot's `seq` follow. The cursor only tells
   * whether the snapshot comes from the same herdr-core process; if not (or
   * if its `seq` is ahead of the snapshot's), the snapshot says `restarted`.
   * Events are never dropped because of a cursor.
   */
  cursor?: EventCursor;
}

export type EventListener = (event: RuntimeEvent) => void;

/** A live subscription to terminal changes. */
export interface EventStream {
  /** Resolves with the first snapshot's cursor once subscribed. */
  readonly ready: Promise<EventCursor>;
  /**
   * Resolves when the stream ends: after {@link close}, or with the error that
   * ended it (herdr-core went away). Callers reconnect and reconcile (§7.8).
   */
  readonly closed: Promise<{ error?: RuntimeError }>;
  /** The last event's cursor, to pass to the next subscription; `undefined` before the snapshot. */
  readonly cursor: EventCursor | undefined;
  close(): void;
}

// ── Attach (§7.10) ────────────────────────────────────────────────────────────

export interface AttachOptions {
  cols: number;
  rows: number;
  /** Scrollback lines to show first. */
  history?: number;
  /** Watch only: never type or resize. */
  observe?: boolean;
}

/** A raw, bidirectional stream to a live terminal. */
export interface AttachSession {
  /** Called with every chunk the terminal paints. */
  onData(listener: (data: Uint8Array) => void): void;
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** Detaches; the terminal keeps running. */
  close(): void;
  /** Resolves when the stream has ended. */
  readonly closed: Promise<void>;
}

// ── The interface ─────────────────────────────────────────────────────────────

export interface NodeRuntime {
  /** Runs a program without a terminal on a node and returns its output. */
  exec(node: string, argv: string[], options?: ExecOptions): Promise<ExecResult>;
  /**
   * Starts a kept terminal on a node, in the background and without a parent
   * (D22, spike S3), and returns it once it runs.
   */
  start(node: string, argv: string[], options?: StartOptions): Promise<TerminalInfo>;
  /**
   * Terminals carrying all of `labels`, finished ones too; on one node, or on
   * every connected node when `node` is left out.
   */
  list(node?: string, labels?: Record<string, string>): Promise<TerminalInfo[]>;
  /** The machines the control node's herdr-core knows, with their state. */
  machines(): Promise<MachineState[]>;
  /** Follows terminal changes on every connected node. */
  events(filter: EventFilter, listener: EventListener): EventStream;
  /** Pastes text into a terminal and presses Enter (herdr-core may wrap it in `<hc>` tags). */
  send(terminal: TerminalAddress, text: string, options?: SendOptions): Promise<SendResult>;
  /** Presses named keys (`enter`, `esc`, `ctrl+c`, `a`); text arrives verbatim. */
  keys(terminal: TerminalAddress, keys: string[]): Promise<void>;
  /** The screen plus `lines` of history, as text. */
  read(terminal: TerminalAddress, lines?: number): Promise<ReadResult>;
  /** Opens a raw stream to a live terminal. */
  attach(terminal: TerminalAddress, options: AttachOptions): Promise<AttachSession>;
  /** Ends a terminal's program and returns the terminal as it ended. */
  kill(terminal: TerminalAddress): Promise<TerminalInfo>;
  /**
   * Removes a finished terminal, so it no longer lists (`cleanup`, §7.8).
   * Fails `live` while its program runs and `not_found` once it is gone.
   */
  remove(terminal: TerminalAddress): Promise<void>;
}

/**
 * Why a runtime operation failed. `kind` is herdr-core's stable error kind
 * (`not_found`, `machine_unknown`, `blocked`, `finished`, `unavailable`, …) or
 * one of the adapter's own: `unknown_node` (not in the config), `hc_missing`
 * (no `hc` to run), `protocol` (an answer it couldn't read), `timeout`.
 * `unanswered` when herdr-core went away before it answered the call.
 */
export class RuntimeError extends Error {
  override readonly name = "RuntimeError";
  constructor(
    readonly kind: string,
    message: string,
    readonly hint?: string,
    readonly unanswered = false,
  ) {
    super(message);
  }
}

/**
 * Whether an operation that failed with `error` may have been done all the
 * same: herdr-core gave no answer, or none that says it wasn't.
 */
export function mayHaveHappened(error: unknown): boolean {
  if (!(error instanceof RuntimeError)) return true;
  return error.unanswered || error.kind === "timeout" || error.kind === "protocol";
}
