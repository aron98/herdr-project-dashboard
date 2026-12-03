/** Tests of the performance fixture generator and the benchmark's arithmetic. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { inboxItems } from "../views/inbox.ts";
import {
  type BenchResult,
  budgetMisses,
  formatMemory,
  MEMORY_BUDGET_BYTES,
  percentile,
} from "./bench.ts";
import { FIXTURE_NOW, generateFixture } from "./fixture.ts";

let dirs: string[] = [];
beforeEach(() => {
  dirs = [];
});
afterEach(async () => {
  await Promise.all(dirs.map(removeDir));
});
async function dir(): Promise<string> {
  const d = await tempDir();
  dirs.push(d);
  return d;
}

describe("generateFixture", () => {
  test("writes the asked number of projects and tickets, which load without problems", async () => {
    const d = await dir();
    const summary = await generateFixture(d, { projects: 10, tickets: 205 });
    expect(summary.projects).toBe(10);
    expect(summary.tickets).toBe(205);

    const store = await Store.open({ dataDir: d });
    try {
      expect(store.problems()).toEqual([]);
      expect(store.projects()).toHaveLength(10);
      const counts = store.projects().map((p) => store.tickets(p.slug).length);
      expect(counts.reduce((a, b) => a + b, 0)).toBe(205);
      // Shared out evenly: the first five projects take the remainder.
      expect(counts).toEqual([21, 21, 21, 21, 21, 20, 20, 20, 20, 20]);
      // One project in ten has its own workflow.
      expect(store.hasProjectWorkflow("project-10")).toBe(true);
      expect(store.hasProjectWorkflow("project-01")).toBe(false);
      // Runs, reviews and the inbox are populated.
      expect(store.runs().length).toBeGreaterThan(0);
      const kinds = new Set(inboxItems(store, FIXTURE_NOW).map((i) => i.kind));
      expect(kinds).toContain("draft");
      expect(kinds).toContain("human_review");
      for (const key of summary.sampleKeys) expect(store.findTicket(key)).toBeDefined();
    } finally {
      await store.close();
    }
  });

  test("is the same for the same seed", async () => {
    const [a, b, c] = [await dir(), await dir(), await dir()];
    await generateFixture(a, { projects: 2, tickets: 40, git: false });
    await generateFixture(b, { projects: 2, tickets: 40, git: false });
    await generateFixture(c, { projects: 2, tickets: 40, git: false, seed: 2 });
    const file = (d: string) => readFile(join(d, "projects/project-01/tickets/P01-15.md"), "utf8");
    expect(await file(a)).toBe(await file(b));
    expect(await file(a)).not.toBe(await file(c));
  });

  test("commits the folder to git unless asked not to", async () => {
    const [withGit, without] = [await dir(), await dir()];
    await generateFixture(withGit, { projects: 1, tickets: 5 });
    await generateFixture(without, { projects: 1, tickets: 5, git: false });
    expect(await readdir(withGit)).toContain(".git");
    expect(await readdir(without)).not.toContain(".git");
  });

  test("needs at least one ticket per project", async () => {
    expect(generateFixture(await dir(), { projects: 3, tickets: 2 })).rejects.toThrow();
  });
});

describe("percentile", () => {
  test("nearest rank", () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(values, 95)).toBe(95);
    expect(percentile(values, 50)).toBe(50);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 95)).toBe(0);
  });
});

describe("budgetMisses", () => {
  const result = (p95: number, rss: number, peakRss = rss): BenchResult => ({
    endpoints: [{ endpoint: "GET /v1/pulse", requests: 1, p50: p95, p95, max: p95 }],
    p95,
    worstP95: p95,
    memory: { rss, peakRss, heapUsed: 0, settleMs: 1000, collections: 2 },
    startupMs: 0,
    settings: {},
  });

  test("none within budget", () => {
    expect(budgetMisses(result(10, MEMORY_BUDGET_BYTES - 1))).toEqual([]);
  });

  test("a slow endpoint and too much memory", () => {
    const misses = budgetMisses(result(50, MEMORY_BUDGET_BYTES));
    expect(misses).toHaveLength(2);
    expect(misses[0]).toContain("GET /v1/pulse");
    expect(misses[1]).toContain("memory");
  });

  test("N5 holds the settled memory, not the peak", () => {
    const MiB = 1024 * 1024;
    expect(budgetMisses(result(10, 150 * MiB, 230 * MiB))).toEqual([]);
    expect(budgetMisses(result(10, 200 * MiB, 230 * MiB))).toEqual([
      "engine memory: settled 200 MB (budget 200 MB)",
    ]);
  });
});

describe("formatMemory", () => {
  test("the settled size with its margin, then the peak and heap", () => {
    const MiB = 1024 * 1024;
    expect(
      formatMemory({
        memory: {
          rss: 120 * MiB,
          peakRss: 175 * MiB,
          heapUsed: 21 * MiB,
          settleMs: 1000,
          collections: 3,
        },
      }),
    ).toBe(
      "engine memory: settled 120 MB (budget 200 MB, margin 80 MB, after 1000 ms idle and 3 full GCs); peak 175 MB, heap 21 MB",
    );
  });
});
