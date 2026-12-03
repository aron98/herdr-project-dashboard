/** Tests of the peak memory's unit (`memory.ts`). */
import { describe, expect, test } from "bun:test";
import {
  COLLECTION_PAUSE_MS,
  MAX_COLLECTIONS,
  type MemoryReading,
  peakRssBytes,
  readMemory,
  settledMemory,
} from "./memory.ts";

const MiB = 1024 * 1024;

describe("peakRssBytes", () => {
  test("kibibytes, as Node and Bun report on Linux and macOS", () => {
    // 176 MiB peak while 130 MiB is resident.
    expect(peakRssBytes(176 * 1024, 130 * MiB)).toBe(176 * MiB);
  });

  test("bytes, as macOS's getrusage gives when a runtime passes it through", () => {
    expect(peakRssBytes(176 * MiB, 130 * MiB)).toBe(176 * MiB);
  });

  test("a peak equal to the resident size, in bytes", () => {
    expect(peakRssBytes(130 * MiB, 130 * MiB)).toBe(130 * MiB);
  });

  test("never less than the resident size", () => {
    // A stale or unsupported maxRSS (0 on some platforms).
    expect(peakRssBytes(0, 130 * MiB)).toBe(130 * MiB);
    expect(peakRssBytes(100 * 1024, 130 * MiB)).toBe(130 * MiB);
  });
});

describe("readMemory", () => {
  test("this process's peak is in bytes, at least its resident size", () => {
    const memory = readMemory();
    expect(memory.peakRss).toBeGreaterThanOrEqual(memory.rss);
    // A unit mix-up would be off by a factor of 1024.
    expect(memory.peakRss).toBeLessThan(memory.rss * 64);
    expect(memory.rss).toBeGreaterThan(MiB);
  });

  test("Bun reports maxRSS in kibibytes on this platform", () => {
    const { rss } = process.memoryUsage();
    const { maxRSS } = process.resourceUsage();
    expect(maxRSS).toBeLessThan(rss);
    expect(maxRSS * 1024).toBeGreaterThanOrEqual(rss * 0.9);
  });
});

describe("settledMemory", () => {
  /** A process whose resident size after each collection is the next of `sizes`. */
  function fake(sizes: number[]) {
    const events: string[] = [];
    let collected = 0;
    return {
      events,
      collect: () => {
        collected++;
        events.push("gc");
      },
      read: (): MemoryReading => {
        const rss = sizes[Math.min(collected, sizes.length) - 1] as number;
        return { rss, peakRss: 230 * MiB, heapUsed: 20 * MiB };
      },
      sleep: async (ms: number) => {
        events.push(`sleep ${ms}`);
      },
    };
  }

  test("waits, then collects until the resident size stops falling", async () => {
    const process = fake([180 * MiB, 150 * MiB, 140 * MiB, 139.5 * MiB, 100 * MiB]);
    const memory = await settledMemory({ settleMs: 1000, ...process });
    expect(memory).toEqual({
      rss: 139.5 * MiB,
      peakRss: 230 * MiB,
      heapUsed: 20 * MiB,
      settleMs: 1000,
      collections: 4,
    });
    expect(process.events).toEqual([
      "sleep 1000",
      "gc",
      `sleep ${COLLECTION_PAUSE_MS}`,
      "gc",
      `sleep ${COLLECTION_PAUSE_MS}`,
      "gc",
      `sleep ${COLLECTION_PAUSE_MS}`,
      "gc",
    ]);
  });

  test("at least two collections, to see that it has settled", async () => {
    const memory = await settledMemory({ settleMs: 0, ...fake([140 * MiB]) });
    expect(memory.collections).toBe(2);
    expect(memory.rss).toBe(140 * MiB);
  });

  test("stops after the most collections even while it still falls", async () => {
    const sizes = Array.from({ length: 10 }, (_, i) => (200 - i * 10) * MiB);
    const memory = await settledMemory({ settleMs: 0, ...fake(sizes) });
    expect(memory.collections).toBe(MAX_COLLECTIONS);
    expect(memory.rss).toBe(sizes[MAX_COLLECTIONS - 1] as number);
  });

  test("a rise counts as settled", async () => {
    const memory = await settledMemory({ settleMs: 0, ...fake([140 * MiB, 141 * MiB]) });
    expect(memory.collections).toBe(2);
    expect(memory.rss).toBe(141 * MiB);
  });

  test("this process, with Bun's full collection", async () => {
    const memory = await settledMemory({ settleMs: 10 });
    expect(memory.settleMs).toBe(10);
    expect(memory.collections).toBeGreaterThanOrEqual(2);
    expect(memory.rss).toBeGreaterThan(MiB);
    expect(memory.peakRss).toBeGreaterThanOrEqual(memory.rss);
  });
});
