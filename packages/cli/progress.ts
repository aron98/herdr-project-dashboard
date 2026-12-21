/**
 * Progress of long steps (`board setup`, `board engine install`, `board nodes
 * add`, `board nodes setup`): each step names itself before it starts, so a
 * slow one (a compile, a copy, a login over a slow SSH proxy) is never
 * silent.
 *
 * Progress goes to standard error, so standard output stays the command's
 * answer (`--json`). Without a terminal each step is one plain line; in a
 * terminal the line has a spinner and the time so far, and stays (with the
 * time it took) only when the step took a second or more. A step that takes
 * longer than it usually does says so, and what it waits for.
 */
import type { CliContext, Exec, ExecOptions, ExecResult } from "./context.ts";

/** A terminal to draw the spinner on (standard error, when it is one). */
export interface ProgressTerminal {
  write(text: string): void;
  /**
   * Calls `handler` when the person presses Ctrl+C, before the command
   * ends; returns what stops listening.
   */
  onInterrupt?(handler: () => void): () => void;
}

export interface StepOptions<T = unknown> {
  /** How long the step usually takes, in ms; after that it says it is still waiting. */
  usualMs?: number;
  /** What it waits for, for that line ("homelab to answer over SSH"). */
  waitingFor?: string;
  /**
   * The step talks to the person (an `ssh` that may ask for a password or a
   * host key): its line is printed, but no spinner is drawn over it.
   */
  interactive?: boolean;
  /**
   * Whether what `fn` resolved with is a failure (a program's non-zero
   * exit), for a step that reports failure as a value, not by throwing.
   */
  failed?: (result: T) => boolean;
}

const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
/** How long a step usually takes unless it says otherwise. */
export const DEFAULT_USUAL_MS = 10_000;
/** A step that took this long keeps its line in a terminal. */
const KEEP_AFTER_MS = 1_000;
const CLEAR = "\r\x1b[K";

export class Progress {
  private depth = 0;
  /** The step drawn on the terminal now, if any. */
  private drawn: { label: string; started: number; frame: number } | undefined;

  constructor(
    /** Prints a whole line of progress without a terminal. */
    private readonly line: (text: string) => void,
    /** The terminal to draw on; none: plain lines. */
    private readonly terminal?: ProgressTerminal,
    private readonly tickMs = 100,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Runs `fn` as the step `label` ("Copying board-engine to homelab").
   * A step inside another is part of it and says nothing of its own.
   */
  async step<T>(label: string, fn: () => Promise<T>, options: StepOptions<T> = {}): Promise<T> {
    if (this.depth > 0) return fn();
    this.depth++;
    const started = this.now();
    const usualMs = options.usualMs ?? DEFAULT_USUAL_MS;
    const spin = this.terminal !== undefined && !options.interactive;
    let timer: ReturnType<typeof setInterval> | undefined;
    let slowSaid = false;
    const slow = () => {
      if (slowSaid || this.now() - started < usualMs) return;
      slowSaid = true;
      this.print(slowLine(label, this.now() - started, usualMs, options.waitingFor));
    };
    let offInterrupt: (() => void) | undefined;
    if (spin) {
      this.drawn = { label, started, frame: 0 };
      // Ctrl+C takes the spinner away, so the prompt comes back on a clean line.
      offInterrupt = this.terminal?.onInterrupt?.(() => this.clear());
      this.draw();
      timer = setInterval(() => {
        if (this.drawn) this.drawn.frame++;
        slow();
        this.draw();
      }, this.tickMs);
    } else {
      this.print(`${label}…`);
      // A step that asks the person waits for them, not for a machine.
      if (!options.interactive) timer = setInterval(slow, Math.min(usualMs, this.tickMs * 10));
    }
    let failed = false;
    try {
      const result = await fn();
      failed = options.failed?.(result) ?? false;
      return result;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      clearInterval(timer);
      offInterrupt?.();
      this.depth--;
      if (spin) {
        this.clear();
        this.drawn = undefined;
        const took = this.now() - started;
        // A step that failed keeps its line, marked, whatever it took.
        if (failed) this.terminal?.write(`${label}… failed (${seconds(took)})\n`);
        else if (took >= KEEP_AFTER_MS) this.terminal?.write(`${label}… (${seconds(took)})\n`);
      } else if (failed && this.terminal) {
        // A step that asked the person has its line already; its failure gets one too.
        this.terminal.write(`${label}… failed (${seconds(this.now() - started)})\n`);
      }
    }
  }

  /** Takes the spinner's line off the terminal before other output; the next tick draws it again. */
  clear(): void {
    if (this.drawn) this.terminal?.write(CLEAR);
  }

  private draw(): void {
    const d = this.drawn;
    if (!d || !this.terminal) return;
    const frame = FRAMES[d.frame % FRAMES.length];
    this.terminal.write(`${CLEAR}${frame} ${d.label}… ${seconds(this.now() - d.started)}`);
  }

  private print(text: string): void {
    if (this.terminal) {
      this.clear();
      this.terminal.write(`${text}\n`);
      this.draw();
    } else {
      this.line(text);
    }
  }
}

function seconds(ms: number): string {
  return `${Math.floor(ms / 1000)} s`;
}

function slowLine(label: string, tookMs: number, usualMs: number, waitingFor?: string): string {
  const what = label.charAt(0).toLowerCase() + label.slice(1);
  const usual = usualMs >= 60_000 ? `${Math.round(usualMs / 60_000)} min` : seconds(usualMs);
  return (
    `Still ${what} after ${seconds(tookMs)} (it usually takes under ${usual})` +
    (waitingFor ? `: waiting for ${waitingFor}.` : ".")
  );
}

/**
 * Keyed by `err`, not the context: callers pass the context on spread
 * (`{ ...context, out }`), and a step inside another must still find it.
 */
const byErr = new WeakMap<CliContext["err"], Progress>();

/** The progress of `context`'s command: `context.progress`, else plain lines on standard error. */
export function progressFor(context: CliContext): Progress {
  if (context.progress) return context.progress;
  let progress = byErr.get(context.err);
  if (!progress) {
    progress = new Progress(context.err);
    byErr.set(context.err, progress);
  }
  return progress;
}

/** `context`'s way of running programs (`context.exec`, else `spawn`), each run a step. */
export function execFor(context: CliContext, spawn: Exec): Exec {
  return execWithProgress(context.exec ?? spawn, progressFor(context));
}

/**
 * Runs each program as a step: the label its caller gives (`step`), else
 * one read from its arguments ("Copying board-engine to homelab" for `scp`,
 * "Running commands on homelab" for `ssh`). A program on this machine
 * without a label is quick, and runs without one.
 */
export function execWithProgress(exec: Exec, progress: Progress): Exec {
  return (argv, options = {}) => {
    const step = stepOf(argv, options);
    if (!step) return exec(argv, options);
    return progress.step(step.label, () => exec(argv, options), {
      ...(options.usualMs !== undefined ? { usualMs: options.usualMs } : { usualMs: step.usualMs }),
      ...(step.waitingFor !== undefined ? { waitingFor: step.waitingFor } : {}),
      ...(options.interactive ? { interactive: true } : {}),
      failed: (result: ExecResult) => failedRun(options, result),
    });
  };
}

/**
 * Whether a run failed: a non-zero exit, unless the caller takes one as an
 * answer (`mayFail`). Even then, an exit above 128 is a failure: a program
 * killed by a signal (at its timeout: 143), or `ssh`'s and `scp`'s own
 * failure (255).
 */
function failedRun(options: ExecOptions, result: ExecResult): boolean {
  if (result.code === 0) return false;
  return !options.mayFail || result.code > 128;
}

interface ExecStep {
  label: string;
  usualMs: number;
  waitingFor?: string;
}

function stepOf(argv: readonly string[], options: ExecOptions): ExecStep | undefined {
  const program = argv[0] ?? "";
  const remote = program === "ssh" || program === "scp" ? sshHost(argv) : undefined;
  const waitingFor =
    options.waitingFor ?? (remote ? `${remote.host} to answer over SSH` : undefined);
  const usualMs = program === "scp" ? 60_000 : DEFAULT_USUAL_MS;
  const base = { usualMs, ...(waitingFor !== undefined ? { waitingFor } : {}) };
  if (options.step) return { label: options.step, ...base };
  if (!remote) return undefined;
  if (program === "scp") {
    return { label: `Copying ${basename(remote.source ?? "")} to ${remote.host}`, ...base };
  }
  return { label: `Running commands on ${remote.host}`, ...base };
}

/** SSH options that take a value (`ssh -o X host`). */
const VALUED = new Set("BbcDEeFIiJLlmOoPpQRSWw".split("").map((c) => `-${c}`));

/** The host `ssh` or `scp` connects to, and the file `scp` copies. */
function sshHost(argv: readonly string[]): { host: string; source?: string } | undefined {
  const rest: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (rest.length === 0 && arg === "--") continue;
    if (rest.length === 0 && arg.startsWith("-")) {
      if (VALUED.has(arg)) i++;
      continue;
    }
    rest.push(arg);
  }
  if (argv[0] === "scp") {
    const to = rest.at(-1) ?? "";
    const at = to.indexOf(":");
    return at > 0 ? { host: to.slice(0, at), source: rest[0] ?? "" } : undefined;
  }
  return rest[0] ? { host: rest[0] } : undefined;
}

function basename(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

/**
 * A step's label from what a script on `host` does ("changing
 * authorized_keys" → "Changing authorized_keys on homelab").
 */
export function labelOf(what: string, host: string): string {
  const first = what.split(" ")[0] ?? "";
  const action = first.endsWith("ing")
    ? what.charAt(0).toUpperCase() + what.slice(1)
    : `Running ${what}`;
  return `${action} on ${host}`;
}

/**
 * The progress of a `board` command (`main`): the one given, else plain
 * lines through `err`, with a spinner on `terminal()` (standard error, when
 * it is a terminal), unless the caller took standard error over (as tests
 * do): then never a spinner, and never on standard output.
 */
export function commandProgress(
  given: { progress?: Progress; err?: unknown },
  err: (text: string) => void,
  terminal: () => ProgressTerminal | undefined = defaultProgressTerminal,
): Progress {
  return given.progress ?? new Progress(err, given.err === undefined ? terminal() : undefined);
}

/** What `defaultProgressTerminal` needs of the process; tests pass a fake. */
export interface ProgressProcess {
  stderr: { isTTY?: boolean; write(text: string): unknown };
  env: Readonly<Record<string, string | undefined>>;
  once(signal: "SIGINT", listener: () => void): unknown;
  off(signal: "SIGINT", listener: () => void): unknown;
  exit(code: number): never;
}

/**
 * The terminal progress draws on: standard error, when it is a terminal
 * and not a dumb one. Ctrl+C clears the spinner, then ends the command as
 * it would have (exit code 130).
 */
export function defaultProgressTerminal(
  proc: ProgressProcess = process as unknown as ProgressProcess,
): ProgressTerminal | undefined {
  if (!proc.stderr.isTTY || proc.env.TERM === "dumb") return undefined;
  return {
    write: (text) => void proc.stderr.write(text),
    onInterrupt: (handler) => {
      const listener = () => {
        handler();
        proc.exit(130);
      };
      proc.once("SIGINT", listener);
      return () => void proc.off("SIGINT", listener);
    },
  };
}
