/** Tests of the peak memory's unit (`memory.ts`). */
import { describe, expect, test } from "bun:test";
import { engineMemory, peakRssBytes } from "./memory.ts";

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

describe("engineMemory", () => {
  test("this process's peak is in bytes, at least its resident size", () => {
    const memory = engineMemory();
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
