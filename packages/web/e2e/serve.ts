/**
 * The server Playwright tests against: the engine's API server with an empty
 * temporary data folder and a fresh build of the web board. Run by
 * `playwright.config.ts`; never touches the person's own config or data.
 *
 *   bun packages/web/e2e/serve.ts <port>
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// By path: the engine depends on this package, so this package can't depend
// on the engine without a cycle in the workspace's node_modules.
import { Store, startServer } from "../../engine/index.ts";
import { buildWebBundle } from "../bundle.ts";

export const E2E_TOKEN = "e2e-human-token-0123456789";

const port = Number(process.argv[2] ?? "7399");
const dataDir = await mkdtemp(join(tmpdir(), "herdr-board-e2e-"));
const store = await Store.open({ dataDir });
const server = startServer({
  store,
  humanToken: E2E_TOKEN,
  bind: `127.0.0.1:${port}`,
  web: await buildWebBundle(),
});
console.log(`web board e2e server on ${server.url.href}`);

async function shutdown(): Promise<void> {
  await server.stop();
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
