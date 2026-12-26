/**
 * How the adapter reaches herdr-core: `hc connect` speaks its JSON-RPC API
 * over stdin and stdout, one message per line. Every call runs its own
 * `hc connect`, so a stuck call can't hold up others; an event subscription
 * keeps one open. Attaching runs `hc attach` in a pseudo-terminal, because
 * herdr-core streams terminals only on framed connections.
 *
 * This file and `hc-runtime.ts` are the only places that run `hc` (§4.4).
 */
import { parseRpcError } from "./hc-protocol.ts";
import { type AttachOptions, type AttachSession, RuntimeError } from "./types.ts";

export type Json = Record<string, unknown>;

export interface CallOptions {
  /** Milliseconds before the call is given up and `hc` ended. */
  timeoutMs?: number;
}

/** An open `events.subscribe`. */
export interface HcSubscription {
  /** The subscription's answer: the snapshot. */
  readonly result: Promise<unknown>;
  /** Resolves when the connection ends; with an error unless it was closed. */
  readonly closed: Promise<RuntimeError | undefined>;
  close(): void;
}

/** The three ways the adapter talks to herdr-core; tests replace them. */
export interface HcTransport {
  call(method: string, params: Json, options?: CallOptions): Promise<unknown>;
  /**
   * Subscribes to events. On the same connection, so from the same
   * herdr-core process, it first asks `server.status`. `onMessage` gets every
   * message in order: the status (`id` 0), the subscription's answer (`id`
   * 1, with the snapshot), then the notifications.
   */
  subscribe(params: Json, onMessage: (message: Json) => void): HcSubscription;
  attach(terminal: string, options: AttachOptions): AttachSession;
}

export interface SpawnHcOptions {
  /** The `hc` binary (default `hc` on the `PATH`). */
  bin?: string;
  /** Variables set on top of the engine's environment for `hc`. */
  env?: Record<string, string>;
  /** Default call timeout (default 30 s). */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
/** ctrl+\: `hc attach` detaches on it. */
const DETACH_KEY = "\x1c";

/** The real transport: spawns `hc`. */
export class SpawnHcTransport implements HcTransport {
  private readonly bin: string;
  private readonly env: Record<string, string | undefined>;
  private readonly timeoutMs: number;

  constructor(options: SpawnHcOptions = {}) {
    this.bin = options.bin ?? "hc";
    this.env = { ...process.env, ...options.env };
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async call(method: string, params: Json, options: CallOptions = {}): Promise<unknown> {
    const proc = this.spawnConnect();
    // Drained alongside stdout, so a chatty hc can't fill the pipe and stall.
    const stderrText = new Response(proc.stderr).text();
    stderrText.catch(() => {});
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new RuntimeError("timeout", `herdr-core didn't answer ${method} in ${timeoutMs} ms`),
        );
      }, timeoutMs);
    });
    const answer = (async () => {
      // stdin stays open until the answer is in: herdr-core ends what a call
      // started (an exec) when its caller goes away.
      writeLine(proc, { jsonrpc: "2.0", id: 1, method, params });
      for await (const line of lines(proc.stdout)) {
        const message = parseLine(line);
        if (message?.id !== 1) continue;
        if ("error" in message) throw parseRpcError(message.error);
        return message.result;
      }
      const stderr = (await stderrText).trim();
      throw new RuntimeError(
        "unavailable",
        `herdr-core ended ${method} without an answer${stderr ? `: ${stderr}` : ""}`,
        undefined,
        true,
      );
    })();
    try {
      return await Promise.race([answer, timeout]);
    } finally {
      clearTimeout(timer);
      end(proc);
    }
  }

  subscribe(params: Json, onMessage: (message: Json) => void): HcSubscription {
    let proc: ConnectProcess;
    try {
      proc = this.spawnConnect();
    } catch (error) {
      const failure = error as RuntimeError;
      const result = Promise.reject(failure);
      result.catch(() => {});
      return { result, closed: Promise.resolve(failure), close: () => {} };
    }
    // Drained so a chatty hc can't fill the pipe and stall the stream.
    new Response(proc.stderr).text().catch(() => {});
    let closing = false;
    let resolveResult: (value: unknown) => void = () => {};
    let rejectResult: (error: RuntimeError) => void = () => {};
    const result = new Promise<unknown>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    // A caller that only awaits `closed` must not see an unhandled rejection.
    result.catch(() => {});
    const closed = (async (): Promise<RuntimeError | undefined> => {
      let error: RuntimeError | undefined;
      try {
        writeLine(proc, { jsonrpc: "2.0", id: 0, method: "server.status", params: {} });
        writeLine(proc, { jsonrpc: "2.0", id: 1, method: "events.subscribe", params });
        // Everything waits for the status, which says which process this is.
        let status = false;
        const held: Json[] = [];
        for await (const line of lines(proc.stdout)) {
          const message = parseLine(line);
          if (!message) continue;
          if ((message.id === 0 || message.id === 1) && "error" in message) {
            throw parseRpcError(message.error);
          }
          if (!status && message.id !== 0) {
            held.push(message);
            continue;
          }
          for (const next of message.id === 0 ? [message, ...held.splice(0)] : [message]) {
            status = true;
            deliver(onMessage, next);
            if (next.id === 1) resolveResult(next.result);
          }
        }
        if (!closing) error = new RuntimeError("unavailable", "herdr-core ended the event stream");
      } catch (caught) {
        // Anything else is the connection itself failing: herdr-core is gone.
        error =
          caught instanceof RuntimeError
            ? caught
            : new RuntimeError("unavailable", `event stream failed: ${String(caught)}`);
      } finally {
        end(proc);
      }
      // Without effect once the snapshot is in.
      rejectResult(error ?? new RuntimeError("closed", "the event stream was closed"));
      return closing ? undefined : error;
    })();
    return {
      result,
      closed,
      close: () => {
        closing = true;
        end(proc);
      },
    };
  }

  attach(terminal: string, options: AttachOptions): AttachSession {
    const argv = [this.bin, "attach", "--history", String(options.history ?? 0)];
    if (options.observe) argv.push("--observe");
    argv.push(terminal);
    const listeners: ((data: Uint8Array) => void)[] = [];
    const early: Uint8Array[] = [];
    const proc = spawnOrThrow(this.bin, () =>
      Bun.spawn(argv, {
        env: this.env,
        terminal: {
          cols: options.cols,
          rows: options.rows,
          data(_terminal, data) {
            if (listeners.length === 0) early.push(data);
            for (const listener of listeners) listener(data);
          },
        },
      }),
    );
    const pty = proc.terminal;
    if (!pty) throw new RuntimeError("unavailable", "no pseudo-terminal for hc attach");
    const closed = proc.exited.then(() => {
      pty.close();
    });
    return {
      onData(listener) {
        listeners.push(listener);
        for (const data of early.splice(0)) listener(data);
      },
      write(data) {
        if (!pty.closed) pty.write(data);
      },
      resize(cols, rows) {
        if (!pty.closed) pty.resize(cols, rows);
      },
      close() {
        if (!pty.closed) pty.write(DETACH_KEY);
        const kill = setTimeout(() => proc.kill(), 1000);
        closed.then(() => clearTimeout(kill));
      },
      closed,
    };
  }

  /** Starts `hc connect`; tests replace it to fail the pipes on purpose. */
  protected spawnConnect(): ConnectProcess {
    return spawnOrThrow(this.bin, () =>
      Bun.spawn([this.bin, "connect"], {
        env: this.env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
  }
}

export type ConnectProcess = Bun.Subprocess<"pipe", "pipe", "pipe">;

function spawnOrThrow<T>(bin: string, spawn: () => T): T {
  try {
    return spawn();
  } catch (error) {
    throw new RuntimeError(
      "hc_missing",
      `can't run ${bin}: ${String(error)}`,
      "install herdr-core",
    );
  }
}

/**
 * Writes one message. A write that fails means herdr-core is gone (the pipe
 * broke, for example with EPIPE once `hc` has exited), so it's `unavailable`.
 */
function writeLine(proc: ConnectProcess, message: Json): void {
  try {
    settle(proc.stdin.write(`${JSON.stringify(message)}\n`));
    settle(proc.stdin.flush());
  } catch (error) {
    throw new RuntimeError("unavailable", `herdr-core went away: ${String(error)}`);
  }
}

/** A failed write that settles later is seen by the reader instead. */
function settle(value: unknown): void {
  if (value instanceof Promise) value.catch(() => {});
}

function end(proc: ConnectProcess): void {
  try {
    proc.stdin.end();
  } catch {
    // Already closed.
  }
  proc.kill();
}

function parseLine(line: string): Json | undefined {
  if (line.trim() === "") return undefined;
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Json)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Hands on a message; a listener that can't take it is a `protocol` error. */
function deliver(onMessage: (message: Json) => void, message: Json): void {
  try {
    onMessage(message);
  } catch (error) {
    throw error instanceof RuntimeError
      ? error
      : new RuntimeError("protocol", `unreadable message: ${String(error)}`);
  }
}

/** The lines of a byte stream, without their line ends. */
export async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      yield buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  buffer += decoder.decode();
  if (buffer !== "") yield buffer;
}

/**
 * `hc machine add --name <name> <target>` on this machine, in this terminal:
 * herdr-core may ask the person something (whether to copy `hc` there).
 * For `board nodes connect` (§7.10), which sets up a client's herdr-core, so
 * it isn't part of the node runtime. Resolves with the exit code.
 */
export async function addMachine(
  target: string,
  name: string,
  options: { bin?: string } = {},
): Promise<number> {
  const bin = options.bin ?? "hc";
  const proc = spawnOrThrow(bin, () =>
    Bun.spawn([bin, "machine", "add", "--name", name, target], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  return proc.exited;
}
