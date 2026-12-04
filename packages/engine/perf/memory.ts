/**
 * The engine's memory as the benchmark reports it (N5).
 *
 * N5 holds the engine's settled resident memory (D79): after the benchmark's
 * requests, the engine is left idle for a moment and a full garbage
 * collection is taken until its resident size stops falling. The peak is
 * reported too, for information; it swings with when the collector happens
 * to run, by tens of MB from run to run on CI.
 *
 * Peak memory comes from `process.resourceUsage().maxRSS`, whose unit depends
 * on who fills it in. The kernel's `getrusage` gives kibibytes on Linux and
 * bytes on macOS. Node and Bun (1.4.5, `BunProcess.cpp`: it divides the
 * macOS value by 1024) both report kibibytes on every platform, but an older
 * or different runtime may pass the macOS bytes through. So the unit is not
 * taken from the platform alone: the current resident size (`rss`, always
 * bytes) tells which one it is.
 */

/** What the engine process prints for `memory`. */
export interface EngineMemory {
  /** Settled resident memory, after the wait and full garbage collections, in bytes. */
  rss: number;
  /** The most resident memory the process has used, in bytes. */
  peakRss: number;
  heapUsed: number;
  /** How long the engine was left idle before the first collection, in ms. */
  settleMs: number;
  /** Full garbage collections taken until the resident size stopped falling. */
  collections: number;
}

/**
 * The peak resident memory in bytes, from `maxRSS` and the current `rss` (bytes).
 *
 * `maxRSS` in kibibytes is about `rss / 1024` or more, but never as large as
 * `rss` itself, which would mean a peak over a thousand times the current
 * size. In bytes it is at least `rss`. So a `maxRSS` of at least `rss` is
 * bytes, and anything less is kibibytes. The peak is never less than `rss`.
 */
export function peakRssBytes(maxRSS: number, rss: number): number {
  const bytes = maxRSS >= rss ? maxRSS : maxRSS * 1024;
  return Math.max(bytes, rss);
}

/** One reading of this process's memory, without collecting first. */
export interface MemoryReading {
  rss: number;
  peakRss: number;
  heapUsed: number;
}

export function readMemory(): MemoryReading {
  const usage = process.memoryUsage();
  return {
    rss: usage.rss,
    peakRss: peakRssBytes(process.resourceUsage().maxRSS, usage.rss),
    heapUsed: usage.heapUsed,
  };
}

/** Resident memory that falls by less than this between collections has settled. */
export const SETTLED_TOLERANCE_BYTES = 1024 * 1024;
/** At most this many full collections. */
export const MAX_COLLECTIONS = 5;
/** The pause between collections, so freed pages can go back to the system. */
export const COLLECTION_PAUSE_MS = 100;

export interface SettleOptions {
  /** How long to leave the process idle before the first collection, in ms. */
  settleMs: number;
  /** A full garbage collection; `Bun.gc(true)` by default. */
  collect?: () => void;
  read?: () => MemoryReading;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * This process's settled memory: waits `settleMs`, then takes full garbage
 * collections, {@link COLLECTION_PAUSE_MS} apart, until the resident size
 * falls by less than {@link SETTLED_TOLERANCE_BYTES} (at most
 * {@link MAX_COLLECTIONS}). The peak is the one read last: the highest.
 */
export async function settledMemory(options: SettleOptions): Promise<EngineMemory> {
  const collect = options.collect ?? (() => Bun.gc(true));
  const read = options.read ?? readMemory;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  await sleep(options.settleMs);
  collect();
  let reading = read();
  let collections = 1;
  while (collections < MAX_COLLECTIONS) {
    await sleep(COLLECTION_PAUSE_MS);
    collect();
    const next = read();
    collections++;
    const fell = reading.rss - next.rss;
    reading = next;
    if (fell < SETTLED_TOLERANCE_BYTES) break;
  }
  return { ...reading, settleMs: options.settleMs, collections };
}

/**
 * `--settle` (`bench.ts`) and the `memory <settleMs>` command
 * (`engine-process.ts`) as milliseconds: a whole number, 0 or more. Anything
 * else is refused, rather than becoming `NaN` and an idle time of none.
 */
export function parseSettleMs(text: string): number {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `the settle time must be a whole number of milliseconds, not ${JSON.stringify(text)}`,
    );
  }
  return Number(trimmed);
}
