/**
 * N1 and N5 in CI: the engine, on a data folder of 50 projects and 5,000
 * tickets, answers every read endpoint with a p95 under 50 ms and stays under
 * 200 MB. A sampled check, to keep the test suite fast: a few requests per
 * endpoint. `bun run bench` runs the full benchmark.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { MEMORY_SETTINGS } from "../memory-settings.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import {
  type BenchResult,
  budgetMisses,
  formatResult,
  MEMORY_BUDGET_BYTES,
  P95_BUDGET_MS,
  runBenchmark,
} from "./bench.ts";
import { generateFixture } from "./fixture.ts";

let dir: string;
let result: BenchResult;

beforeAll(async () => {
  dir = await tempDir();
  const fixture = await generateFixture(dir, { projects: 50, tickets: 5000 });
  result = await runBenchmark({ dataDir: dir, fixture, rounds: 20, warmup: 2 });
}, 120_000);

afterAll(async () => {
  await removeDir(dir);
});

test("every read endpoint answers with a p95 under 50 ms at 5,000 tickets (N1)", () => {
  if (result.worstP95 >= P95_BUDGET_MS) console.error(formatResult(result));
  for (const timing of result.endpoints) {
    expect(timing.requests).toBe(20);
    expect({ endpoint: timing.endpoint, p95Under50ms: timing.p95 < P95_BUDGET_MS }).toEqual({
      endpoint: timing.endpoint,
      p95Under50ms: true,
    });
  }
});

test("the engine stays under 200 MB at 5,000 tickets (N5)", () => {
  if (result.memory.peakRss >= MEMORY_BUDGET_BYTES) console.error(formatResult(result));
  expect(result.memory.peakRss).toBeGreaterThan(0);
  expect(result.memory.peakRss).toBeLessThan(MEMORY_BUDGET_BYTES);
  expect(budgetMisses(result)).toEqual([]);
});

test("the benchmark runs the engine with its memory settings, as board-engine does", () => {
  // A setting already in this environment is the engine's to keep.
  const expected = Object.fromEntries(
    Object.entries(MEMORY_SETTINGS).map(([name, value]) => [name, process.env[name] ?? value]),
  );
  expect(result.settings).toEqual(expected);
});
