/**
 * The engine's memory as the benchmark reports it (N5).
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
  /** Resident memory after a garbage collection, in bytes. */
  rss: number;
  /** The most resident memory the process has used, in bytes. */
  peakRss: number;
  heapUsed: number;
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

/** This process's memory, after a full garbage collection. */
export function engineMemory(): EngineMemory {
  Bun.gc(true);
  const usage = process.memoryUsage();
  return {
    rss: usage.rss,
    peakRss: peakRssBytes(process.resourceUsage().maxRSS, usage.rss),
    heapUsed: usage.heapUsed,
  };
}
