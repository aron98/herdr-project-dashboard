/**
 * The performance benchmark of the read endpoints (§13.3), health and the
 * change feed's long poll (§13.1) against a generated data folder (`fixture.ts`): N1 (p95 under 50 ms at 50 projects and 5,000
 * tickets) and N5 (memory under 200 MB at that size).
 *
 * The engine runs as its own process (`engine-process.ts`). One client sends
 * requests one after another, cycling through the endpoints so each sees the
 * same conditions, and times each response on the local host, as a mod or
 * the CLI would see it. N5 holds the engine's settled resident memory (D79):
 * after the requests the engine is left idle for `--settle` ms (default
 * 1000), then takes full garbage collections until its resident size stops
 * falling (`memory.ts`). Its peak resident memory is reported for
 * information.
 *
 * Usage (heavy, run it through load-lock):
 *
 *     load-lock run --reason "performance benchmark" -- bun run bench
 *     bun packages/engine/perf/bench.ts [--projects 50] [--tickets 5000] [--rounds 200] [--settle 1000] [--dir <dir>]
 *
 * It generates the fixture in a temporary folder, removed afterwards; `--dir`
 * generates it in an empty folder of your choice and keeps it.
 *
 * It exits with 1 when a budget is missed.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_CHANGE_LOG_CAPACITY } from "../store/changes.ts";
import { FIXTURE_NOW, type FixtureSummary, generateFixture } from "./fixture.ts";
import { type EngineMemory, parseSettleMs } from "./memory.ts";

/** N1: p95 response time of every read endpoint. */
export const P95_BUDGET_MS = 50;
/** N5: the engine's settled resident memory. */
export const MEMORY_BUDGET_BYTES = 200 * 1024 * 1024;

export interface BenchOptions {
  dataDir: string;
  fixture: Pick<FixtureSummary, "slugs" | "sampleKeys">;
  /** Requests per endpoint; default 200. */
  rounds?: number;
  /** Requests per endpoint before timing starts; default 5. */
  warmup?: number;
  /** How long the engine stays idle after the requests before its memory is measured, in ms; default 1000. */
  settleMs?: number;
}

/** The default idle time before N5's measurement. */
export const DEFAULT_SETTLE_MS = 1000;

export interface EndpointTiming {
  endpoint: string;
  requests: number;
  p50: number;
  p95: number;
  max: number;
}

export interface BenchResult {
  endpoints: EndpointTiming[];
  /** p95 over every timed request. */
  p95: number;
  /** The worst endpoint p95. */
  worstP95: number;
  memory: EngineMemory;
  startupMs: number;
  /** The engine's memory settings (`memory-settings.ts`) as it ran; `null` if unset. */
  settings: Record<string, string | null>;
}

interface Endpoint {
  name: string;
  path: (i: number) => string;
}

const TOKEN = "bench-token-0123456789abcdef";
const ENGINE = join(import.meta.dir, "engine-process.ts");

/**
 * The change feed's cursor before {@link FEED_CHANGES} changes the benchmark
 * records, so each long poll answers at once with some of them.
 */
interface Feed {
  epoch: string;
  seq: number;
}

/** A full change log (§13.1): the most a long poll can answer with. */
const FEED_CHANGES = DEFAULT_CHANGE_LOG_CAPACITY;

function endpoints(fixture: BenchOptions["fixture"], feed: Feed): Endpoint[] {
  const slug = (i: number) => fixture.slugs[i % fixture.slugs.length] as string;
  const key = (i: number) => fixture.sampleKeys[(i * 7) % fixture.sampleKeys.length] as string;
  return [
    { name: "GET /v1/health", path: () => "/v1/health" },
    {
      // From a cursor somewhere in the log: up to a full log of changes, at once.
      // A poll with the latest cursor waits for a change (up to 20 s) by design.
      name: "GET /v1/events?since",
      path: (i) => `/v1/events?since=${feed.epoch}.${feed.seq + (i % FEED_CHANGES)}`,
    },
    { name: "GET /v1/pulse", path: () => "/v1/pulse" },
    { name: "GET /v1/inbox", path: () => "/v1/inbox" },
    { name: "GET /v1/inbox?project", path: (i) => `/v1/inbox?project=${slug(i)}` },
    { name: "GET /v1/projects", path: () => "/v1/projects" },
    { name: "GET /v1/projects/:slug", path: (i) => `/v1/projects/${slug(i)}` },
    { name: "GET /v1/projects/:slug/workflow", path: (i) => `/v1/projects/${slug(i)}/workflow` },
    { name: "GET /v1/projects/:slug/board", path: (i) => `/v1/projects/${slug(i)}/board` },
    { name: "GET /v1/projects/:slug/tickets", path: (i) => `/v1/projects/${slug(i)}/tickets` },
    {
      name: "GET /v1/projects/:slug/tickets?q&status",
      path: (i) => `/v1/projects/${slug(i)}/tickets?q=pulse&status=todo,refined`,
    },
    { name: "GET /v1/tickets/:key", path: (i) => `/v1/tickets/${key(i)}` },
    { name: "GET /v1/tickets/:key/transitions", path: (i) => `/v1/tickets/${key(i)}/transitions` },
  ];
}

/** Starts the engine on `dataDir`, times the read endpoints and reads its memory. */
export async function runBenchmark(options: BenchOptions): Promise<BenchResult> {
  const rounds = options.rounds ?? 200;
  const warmup = options.warmup ?? 5;
  const child = Bun.spawn(
    [process.execPath, ENGINE, options.dataDir, TOKEN, FIXTURE_NOW.toISOString()],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  const lines = lineReader(child.stdout);
  try {
    const ready = JSON.parse(await lines.next()) as {
      url: string;
      startupMs: number;
      settings: Record<string, string | null>;
    };
    const base = new URL(ready.url);
    child.stdin.write(`changes ${FEED_CHANGES}\n`);
    await child.stdin.flush();
    const { cursor } = JSON.parse(await lines.next()) as { cursor: string };
    const [epoch = "", seq = "0"] = cursor.split(".");
    const list = endpoints(options.fixture, { epoch, seq: Number(seq) });
    const times = list.map(() => [] as number[]);
    const headers = { Authorization: `Bearer ${TOKEN}` };

    for (let i = -warmup; i < rounds; i++) {
      for (const [e, endpoint] of list.entries()) {
        const path = endpoint.path(Math.max(i, 0) + e);
        const start = performance.now();
        const response = await fetch(new URL(path, base), { headers });
        await response.arrayBuffer();
        const elapsed = performance.now() - start;
        if (response.status !== 200) {
          throw new Error(`${path} answered ${response.status}`);
        }
        if (i >= 0) times[e]?.push(elapsed);
      }
    }

    child.stdin.write(`memory ${options.settleMs ?? DEFAULT_SETTLE_MS}\n`);
    await child.stdin.flush();
    const memory = JSON.parse(await lines.next()) as EngineMemory | { error: string };
    if ("error" in memory) throw new Error(`the engine process refused memory: ${memory.error}`);

    const timings = list.map((endpoint, e) => {
      const sorted = [...(times[e] ?? [])].sort((a, b) => a - b);
      return {
        endpoint: endpoint.name,
        requests: sorted.length,
        p50: percentile(sorted, 50),
        p95: percentile(sorted, 95),
        max: sorted[sorted.length - 1] ?? 0,
      };
    });
    const all = times.flat().sort((a, b) => a - b);
    return {
      endpoints: timings,
      p95: percentile(all, 95),
      worstP95: Math.max(...timings.map((t) => t.p95)),
      memory,
      startupMs: ready.startupMs,
      settings: ready.settings,
    };
  } finally {
    child.stdin.end();
    child.kill();
    await child.exited;
  }
}

/** The nearest-rank percentile of sorted values. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(rank, 1)) - 1] as number;
}

/** What missed its budget; empty when the result is within N1 and N5. */
export function budgetMisses(result: BenchResult): string[] {
  const misses = result.endpoints
    .filter((t) => t.p95 >= P95_BUDGET_MS)
    .map((t) => `${t.endpoint}: p95 ${t.p95.toFixed(1)} ms (budget ${P95_BUDGET_MS} ms)`);
  if (result.memory.rss >= MEMORY_BUDGET_BYTES) {
    misses.push(
      `engine memory: settled ${mb(result.memory.rss)} (budget ${mb(MEMORY_BUDGET_BYTES)})`,
    );
  }
  return misses;
}

export function formatResult(result: BenchResult): string {
  const rows = result.endpoints.map(
    (t) =>
      `${t.endpoint.padEnd(44)} ${String(t.requests).padStart(5)} ${ms(t.p50)} ${ms(t.p95)} ${ms(t.max)}`,
  );
  return [
    `${"endpoint".padEnd(44)} ${"n".padStart(5)} ${"p50".padStart(9)} ${"p95".padStart(9)} ${"max".padStart(9)}`,
    ...rows,
    "",
    `all requests p95 ${result.p95.toFixed(1)} ms; worst endpoint p95 ${result.worstP95.toFixed(1)} ms (budget ${P95_BUDGET_MS} ms)`,
    formatMemory(result),
    `engine start-up (store open and server start): ${result.startupMs.toFixed(0)} ms`,
    formatSettings(result),
  ].join("\n");
}

/**
 * The memory line: the settled resident size held to N5's budget, with the
 * margin, then the peak and heap for information.
 */
export function formatMemory(result: Pick<BenchResult, "memory">): string {
  const { memory } = result;
  const margin = MEMORY_BUDGET_BYTES - memory.rss;
  return [
    `engine memory: settled ${mb(memory.rss)} (budget ${mb(MEMORY_BUDGET_BYTES)}, margin ${mb(margin)},`,
    `after ${memory.settleMs} ms idle and ${memory.collections} full GCs);`,
    `peak ${mb(memory.peakRss)}, heap ${mb(memory.heapUsed)}`,
  ].join(" ");
}

/** The settings line: the engine's memory settings as it ran. */
export function formatSettings(result: Pick<BenchResult, "settings">): string {
  return `engine settings: ${Object.entries(result.settings)
    .map(([name, value]) => `${name}=${value ?? "(unset)"}`)
    .join(" ")}`;
}

function ms(value: number): string {
  return `${value.toFixed(1)} ms`.padStart(9);
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(0)} MB`;
}

function lineReader(stream: ReadableStream<Uint8Array>): { next(): Promise<string> } {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return {
    async next() {
      while (!buffered.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("the engine process exited early");
        buffered += decoder.decode(value);
      }
      const newline = buffered.indexOf("\n");
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      return line;
    },
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      projects: { type: "string", default: "50" },
      tickets: { type: "string", default: "5000" },
      rounds: { type: "string", default: "200" },
      settle: { type: "string", default: String(DEFAULT_SETTLE_MS) },
      dir: { type: "string" },
    },
  });
  let settleMs: number;
  try {
    settleMs = parseSettleMs(values.settle);
  } catch (error) {
    console.error(`bench: --settle: ${(error as Error).message}`);
    process.exit(2);
  }
  const dir = values.dir ?? (await mkdtemp(join(tmpdir(), "herdr-board-bench-")));
  try {
    const generated = performance.now();
    const fixture = await generateFixture(dir, {
      projects: Number(values.projects),
      tickets: Number(values.tickets),
    });
    console.log(
      `fixture: ${fixture.projects} projects, ${fixture.tickets} tickets (${(performance.now() - generated).toFixed(0)} ms)\n`,
    );
    const result = await runBenchmark({
      dataDir: dir,
      fixture,
      rounds: Number(values.rounds),
      settleMs,
    });
    console.log(formatResult(result));
    const misses = budgetMisses(result);
    if (misses.length > 0) {
      console.error(`\nover budget:\n${misses.map((m) => `- ${m}`).join("\n")}`);
      process.exitCode = 1;
    } else {
      console.log("\nwithin budget (N1, N5)");
    }
  } finally {
    if (!values.dir) await rm(dir, { recursive: true, force: true });
  }
}
