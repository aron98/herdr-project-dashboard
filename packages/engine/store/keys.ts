/**
 * The per-project ticket key counter (§5.2): `key` is `<PREFIX>-<n>`, and `n`
 * is never reused, not even after a ticket file is deleted.
 *
 * `projects/<slug>/key-counter` holds the highest number assigned so far. It
 * is committed with the rest of the folder, so it moves with it. At start-up
 * the counter is the highest of that file and every number still in use (ticket
 * files and review folders), so a lost or hand-edited counter can't make the
 * engine hand out a key that exists.
 */
import { readdir, readFile } from "node:fs/promises";
import type { TicketKey } from "@herdr-board/core";
import { writeFileAtomic } from "./atomic.ts";

/** Problems found while reading a counter; reported, never fatal. */
export interface CounterProblem {
  path: string;
  message: string;
}

export interface KeyCounterPaths {
  counter: string;
  tickets: string;
  reviews: string;
}

export class KeyCounter {
  /** Writes are chained so the file never goes backwards. */
  private queue: Promise<void> = Promise.resolve();

  private constructor(
    readonly prefix: string,
    private readonly path: string,
    private last: number,
  ) {}

  /** The highest number assigned or in use. */
  get current(): number {
    return this.last;
  }

  /** Reads the counter and the numbers in use. */
  static async load(
    prefix: string,
    paths: KeyCounterPaths,
    problems: CounterProblem[] = [],
  ): Promise<KeyCounter> {
    let stored = 0;
    const text = await readText(paths.counter);
    if (text !== undefined) {
      const trimmed = text.trim();
      if (/^(0|[1-9][0-9]*)$/.test(trimmed) && Number.isSafeInteger(Number(trimmed))) {
        stored = Number(trimmed);
      } else {
        problems.push({
          path: paths.counter,
          message: "the key counter must be a whole number; using the highest key in use",
        });
      }
    }
    const inUse = Math.max(
      highestNumber(prefix, await names(paths.tickets), ".md"),
      highestNumber(prefix, await names(paths.reviews), ""),
    );
    return new KeyCounter(prefix, paths.counter, Math.max(stored, inUse));
  }

  /**
   * Assigns the next key and records it on disk before returning it, so a
   * crash right after can only skip a number, never reuse one.
   */
  async next(): Promise<TicketKey> {
    this.last += 1;
    const value = this.last;
    const write = this.queue.then(() => writeFileAtomic(this.path, `${value}\n`));
    this.queue = write.catch(() => {});
    await write;
    return `${this.prefix}-${value}`;
  }

  /** Raises the counter to at least the number of `key` (for a ticket that appeared by hand). */
  async observe(key: string): Promise<void> {
    const n = keyNumber(this.prefix, key);
    if (n === undefined || n <= this.last) return;
    this.last = n;
    const write = this.queue.then(() => writeFileAtomic(this.path, `${n}\n`));
    this.queue = write.catch(() => {});
    await write;
  }
}

/** The number of `key` if it has this prefix. */
export function keyNumber(prefix: string, key: string): number | undefined {
  const match = /^([A-Z][A-Z0-9]*)-([1-9][0-9]*)$/.exec(key);
  if (!match || match[1] !== prefix) return undefined;
  const n = Number(match[2]);
  return Number.isSafeInteger(n) ? n : undefined;
}

function highestNumber(prefix: string, entries: readonly string[], suffix: string): number {
  let highest = 0;
  for (const entry of entries) {
    if (!entry.endsWith(suffix)) continue;
    const n = keyNumber(prefix, entry.slice(0, entry.length - suffix.length));
    if (n !== undefined && n > highest) highest = n;
  }
  return highest;
}

async function names(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

export function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}
