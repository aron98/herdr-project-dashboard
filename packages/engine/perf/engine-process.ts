/**
 * The engine as its own process, for the benchmark (`bench.ts`): opens the
 * store on a data folder and serves the API, so its memory is the engine's
 * alone (N5).
 *
 * Usage: `bun engine-process.ts <dataDir> <token> <now>`. Prints one JSON line,
 * `{"url", "startupMs"}`, once it serves. Then it answers commands on stdin,
 * one per line, with one JSON line each:
 *
 * - `memory`: `{"rss", "peakRss", "heapUsed"}` in bytes, after a garbage
 *   collection (`memory.ts`).
 * - `changes <n>`: records `n` ticket changes in the change feed (§13.1),
 *   cycling through the tickets, as edits would; answers `{"cursor"}`, the
 *   feed's cursor before them.
 *
 * It exits when stdin closes.
 */
import { startServer } from "../api/server.ts";
import { Store } from "../store/store.ts";
import { engineMemory } from "./memory.ts";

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
      console.log(JSON.stringify(engineMemory()));
    } else if (command.startsWith("changes ")) {
      const cursor = store.changes.cursor();
      const tickets = store
        .projects()
        .flatMap((p) => store.tickets(p.slug).map((t) => ({ project: p.slug, key: t.key })));
      const count = Number(command.slice("changes ".length));
      for (let i = 0; i < count && tickets.length > 0; i++) {
        const ticket = tickets[(i * 37) % tickets.length] as (typeof tickets)[number];
        store.changes.record({ kind: "ticket", ...ticket });
      }
      console.log(JSON.stringify({ cursor }));
    }
    newline = buffered.indexOf("\n");
  }
}

await server.stop();
await store.close();
