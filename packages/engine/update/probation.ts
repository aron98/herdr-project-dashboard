/**
 * A new engine's probation after a switch (spec §4.6, Health check and
 * rollback): it is healthy once, within 3 minutes of its start, it answers
 * its own `GET /v1/health` and the control node's herdr-core answers, and it
 * then keeps running for 60 s. The start script waits for the engine to
 * record that, and goes back to the previous version when it doesn't.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

/** The engine must answer within this time of its start (spec §4.6). */
export const HEALTHY_WITHIN_MS = 3 * 60_000;
/** And then keep running this long. */
export const HEALTHY_FOR_MS = 60_000;
const POLL_MS = 1_000;
/**
 * How long after those two the engine may still record that it is healthy:
 * the start script goes back a little later (`HEALTHY_WAIT_S`), and an
 * engine that took changes by then would lose them.
 */
export const RECORD_WITHIN_MS = 10_000;
/**
 * An engine still running, and not healthy, this long after its start has a
 * start script that is gone: it starts the script itself, to go back.
 */
export const GO_BACK_AFTER_MS = 6 * 60_000;
/** How long one try of the engine or herdr-core may take. */
const TRY_MS = 10_000;

export interface ProbationTimes {
  withinMs?: number;
  forMs?: number;
  pollMs?: number;
  recordMs?: number;
  goBackMs?: number;
}

export interface ProbationOptions extends ProbationTimes {
  /** When the engine started, as `performance.now()` had it. */
  startedAt: number;
  /** Rejects while something the engine needs doesn't answer. */
  check: () => Promise<void>;
  signal: AbortSignal;
}

/**
 * Resolves with `undefined` once the engine is healthy, or with why it
 * isn't when its time is up. Rejects when `signal` aborts.
 */
export async function probation(options: ProbationOptions): Promise<string | undefined> {
  const within = options.withinMs ?? HEALTHY_WITHIN_MS;
  const poll = options.pollMs ?? POLL_MS;
  for (;;) {
    let problem: string;
    try {
      await withTimeout(options.check(), TRY_MS);
      if (performance.now() - options.startedAt <= within) {
        await wait(options.forMs ?? HEALTHY_FOR_MS, options.signal);
        return undefined;
      }
      problem = "it answered too late";
    } catch (error) {
      options.signal.throwIfAborted();
      problem = error instanceof Error ? error.message : String(error);
    }
    if (performance.now() - options.startedAt > within) return problem;
    await wait(poll, options.signal);
  }
}

export function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const end = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", end);
      resolve();
    }, ms);
    signal.addEventListener("abort", end, { once: true });
  });
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms / 1000} s`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The address an engine listening at `url` answers itself at: loopback for every address. */
export function selfUrl(url: URL): URL {
  const self = new URL(url.href);
  if (self.hostname === "0.0.0.0") self.hostname = "127.0.0.1";
  if (self.hostname === "[::]") self.hostname = "[::1]";
  return self;
}

/**
 * Asks the engine at `url` for its health with the human token; rejects
 * unless it answers 200. Not with `fetch`, which would send it through the
 * proxy the engine may have for its downloads. Its own certificate names a
 * host, not the bind address, so it isn't checked.
 */
export function askSelf(url: URL, token: string): Promise<void> {
  const target = new URL("/v1/health", selfUrl(url));
  const options = {
    headers: { authorization: `Bearer ${token}` },
    timeout: TRY_MS,
    agent: false as const,
  };
  return new Promise((resolve, reject) => {
    const answered = (response: { statusCode?: number | undefined; resume(): unknown }) => {
      response.resume();
      if (response.statusCode === 200) resolve();
      else reject(new Error(`the engine answered its own health check ${response.statusCode}`));
    };
    const request =
      target.protocol === "https:"
        ? httpsRequest(target, { ...options, rejectUnauthorized: false }, answered)
        : httpRequest(target, options, answered);
    request.on("timeout", () => request.destroy(new Error("no answer in time")));
    request.on("error", (error) =>
      reject(new Error(`the engine doesn't answer at ${target.origin}: ${error.message}`)),
    );
    request.end();
  });
}
