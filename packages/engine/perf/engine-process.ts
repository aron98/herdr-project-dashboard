/**
 * The engine as its own process, for the benchmark (`bench.ts`): opens the
 * store on a data folder and serves the API, so its memory is the engine's
 * alone (N5).
 *
 * Usage: `bun engine-process.ts <dataDir> <token> <now>`. Prints one JSON line,
 * `{"url", "startupMs"}`, once it serves. Then, for each line `memory` on
 * stdin, it prints `{"rss", "peakRss", "heapUsed"}` in bytes after a garbage
 * collection. It exits when stdin closes.
 */
import { startServer } from "../api/server.ts";
import { Store } from "../store/store.ts";

/** What the engine process prints for `memory`. */
export interface EngineMemory {
  /** Resident memory after a garbage collection. */
  rss: number;
  /** The most resident memory the process has used. */
  peakRss: number;
  heapUsed: number;
}

const [dataDir, token, now] = Bun.argv.slice(2);
if (!dataDir || !token) {
  console.error("usage: bun engine-process.ts <dataDir> <token> [now]");
  process.exit(2);
}
const at = now ? new Date(now) : undefined;

const started = performance.now();
const store = await Store.open({ dataDir });
const server = startServer({
  store,
  humanToken: token,
  bind: "127.0.0.1:0",
  ...(at ? { now: () => at } : {}),
});
console.log(JSON.stringify({ url: server.url.href, startupMs: performance.now() - started }));

const decoder = new TextDecoder();
let buffered = "";
for await (const chunk of Bun.stdin.stream()) {
  buffered += decoder.decode(chunk);
  let newline = buffered.indexOf("\n");
  while (newline >= 0) {
    const command = buffered.slice(0, newline).trim();
    buffered = buffered.slice(newline + 1);
    if (command === "memory") {
      Bun.gc(true);
      const usage = process.memoryUsage();
      const memory: EngineMemory = {
        rss: usage.rss,
        // `maxRSS` is in kilobytes.
        peakRss: process.resourceUsage().maxRSS * 1024,
        heapUsed: usage.heapUsed,
      };
      console.log(JSON.stringify(memory));
    }
    newline = buffered.indexOf("\n");
  }
}

await server.stop();
store.close();
