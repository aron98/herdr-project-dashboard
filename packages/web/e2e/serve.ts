/**
 * The server Playwright tests against: the engine's API server with an empty
 * temporary data folder, a fresh build of the web board, and two nodes on a
 * fake node runtime (`test/fake-runtime`): `self`, and `gpu-box`, which is
 * unreachable, checked before the server starts and then every 30 s. Run
 * by `playwright.config.ts`; never touches the person's own config or data,
 * and never runs the real `hc`.
 *
 * Next to it, on the following port, a fixture makes runs with fake
 * terminals for the agent page (`fixture.ts`):
 * - `POST /runs` `{project, ticket, history?}` starts a terminal that echoes
 *   what is typed, prints `history`, and records a working run with it;
 * - `POST /runs/:id/print` `{text}`: the agent prints;
 * - `POST /runs/:id/exit`: the agent exits;
 * - `GET /runs/:id`: what was typed and the sizes asked for.
 *
 * What only agents make (a review round, a planning run's draft) the tests
 * seed through another test-only server, two ports up (`seed.ts`),
 * which writes them into the store as the engine would. It also speaks for
 * a project chat's agent (`chats.ts`).
 *
 * The issue sync (§14) runs against a fake GitHub (`test/fake-github`), on
 * whose issues the seed endpoint acts too.
 *
 * Three ports up, an HTTPS proxy with a throwaway certificate stands in for
 * `tailscale serve`; its address is the engine's `web_url` (§13.2).
 *
 *   bun packages/web/e2e/serve.ts <port>
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseGlobalConfig } from "@herdr-board/core";
import { appKeyPair, FakeGitHub } from "../../../test/fake-github/github.ts";
import { FakeRuntime, type FakeTerminal } from "../../../test/fake-runtime/runtime.ts";
// By path: the engine depends on this package, so this package can't depend
// on the engine without a cycle in the workspace's node_modules.
import { ApiError } from "../../engine/api/errors.ts";
import { httpsProxy } from "../../engine/api/https-proxy.test-helpers.ts";
import { selfSignedCertificate } from "../../engine/api/tls.test-helpers.ts";
import { PauseEnder } from "../../engine/dispatch/pause.ts";
import { GitHubAppService } from "../../engine/forge/github/credentials.ts";
import { ChatService, NodesService, Store, startServer, Topology } from "../../engine/index.ts";
import { ProjectRemover } from "../../engine/projects/removal.ts";
import { GlobalSettings } from "../../engine/settings/global.ts";
import { SyncService } from "../../engine/sync/service.ts";
import { buildWebBundle } from "../bundle.ts";
import { chatHandler, chatStarter } from "./chats.ts";
import { type FixtureRun, type FixtureTerminal, fixturePort, proxyPort } from "./fixture.ts";
import { SYNC_OWNER, seedHandler } from "./seed.ts";
import { E2E_TOKEN, seedPort } from "./token.ts";

const port = Number(process.argv[2] ?? "7399");
const dataDir = await mkdtemp(join(tmpdir(), "herdr-board-e2e-"));
const configDir = await mkdtemp(join(tmpdir(), "herdr-board-e2e-config-"));
const CONFIG = `# The e2e engine's settings (serve.ts).

[nodes.self]
roles = ["control", "worker"]

[nodes.gpu-box]
roles = ["worker"]
max_agents = 4
`;
await writeFile(join(configDir, "config.toml"), CONFIG);
const parsed = parseGlobalConfig(CONFIG);
if (!parsed.ok) throw new Error("the e2e config.toml is invalid");
const global = parsed.value;
const store = await Store.open({ dataDir, global });
const topology = Topology.fromConfig(global);
const runtime = new FakeRuntime({ topology }).machine(
  "gpu-box",
  "unreachable",
  "it is switched off",
);
const nodes = new NodesService(topology, runtime, {
  onError: () => {},
  // A check after a node's change is named on the feed (§13.1), as in `main.ts`.
  onChecking: () => store.changes.record({ kind: "nodes" }),
});
// As the engine does (`main.ts`), nodes are checked periodically; the first
// check lands before the server answers, so `/v1/health` counts gpu-box from
// the start (`GET /v1/nodes` only reads the last check's readiness, D89).
nodes.start();
await nodes.check();
const settings = await GlobalSettings.open({
  configDir,
  store,
  topology,
  nodes,
  running: global,
  onError: () => {},
});
// Chats run on fake terminals, without a checkout; the tests act as their agents (`chats.ts`).
const chats: ChatService = new ChatService({
  store,
  runtime,
  starter: chatStarter(store, runtime, (run) => chats.started(run, Promise.resolve())),
});
const keys = appKeyPair();
const keyFile = join(configDir, "github-app.pem");
await writeFile(keyFile, keys.privateKey, { mode: 0o600 });
const github = new FakeGitHub({ appId: 42, publicKey: keys.publicKey });
github.install({
  id: 7,
  account: SYNC_OWNER,
  permissions: { issues: "write", metadata: "read" },
});
/** The repositories GitHub fails for (`POST /sync-pass` with `down`). */
const down = new Set<string>();
const app = new GitHubAppService({
  config: () => ({ app_id: 42, private_key_file: keyFile }),
  home: configDir,
  apiUrl: github.url,
  fetch: (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const asked = `${new URL(request.url).pathname} ${await request.clone().text()}`;
    if ([...down].some((name) => asked.includes(name))) return new Response("{}", { status: 502 });
    return github.fetch(request);
  }) as typeof fetch,
});
const sync = new SyncService({ store, github: app, createIntervalMs: 0, settleMs: 100 });
await sync.start();
const remover = new ProjectRemover({
  store,
  runtime,
  topology,
  // No dispatcher, scheduler or pull request follower runs here.
  dispatcher: { whileIdle: (_project, work) => work() },
  pullRequests: { settled: async () => {} },
  scheduler: { readable: true, forget: async () => {} },
  sync,
  github: app,
  now: () => new Date(),
});
// It ends the agents of a pause, and answers as an engine that can't start runs.
const noStart = () =>
  Promise.reject(new ApiError(503, "unavailable", "the engine can't start runs"));
const ender = new PauseEnder({
  store,
  runtime,
  topology,
  now: () => new Date(),
  endChat: (chat) => chats.end(chat),
  onError: () => {},
});
const server = startServer({
  github: app,
  sync,
  remover,
  dispatcher: { restart: noStart, plan: noStart, endPaused: (project) => ender.end(project) },
  settings,
  store,
  nodes,
  humanToken: E2E_TOKEN,
  bind: `127.0.0.1:${port}`,
  webUrl: `https://localhost:${proxyPort(port)}`,
  web: await buildWebBundle(),
  runtime,
  chats,
});
chats.start();
const proxy = await httpsProxy(
  await selfSignedCertificate(configDir),
  () => server.port,
  proxyPort(port),
);
const seeder = Bun.serve({
  hostname: "127.0.0.1",
  port: seedPort(port),
  fetch: seedHandler(store, { github, sync, down }, chatHandler(store, runtime, chats)),
});
console.log(`web board e2e server on ${server.url.href}`);

const terminals = new Map<string, FakeTerminal>();
let runs = 0;

/** Starts an agent terminal that echoes what is typed, as a shell would. */
async function startRun(body: { project: string; ticket: string; history?: string }) {
  const id = `r_e2e${++runs}`;
  const info = await runtime.start("self", ["fake-agent"], { labels: { "board.run": id } });
  const terminal = runtime.terminal(info.address);
  const typed = terminal.typed;
  typed.push = (...items: string[]) => {
    const length = Array.prototype.push.apply(typed, items);
    for (const item of items) if (terminal.live) terminal.print(item.replace(/\r/g, "\r\n"));
    return length;
  };
  if (body.history) terminal.print(body.history);
  await store.writeRun({
    id,
    kind: "implement",
    project: body.project,
    ticket: body.ticket,
    profile: "implementer",
    node: "self",
    terminal: info.address,
    worktree: `/tmp/e2e/${body.ticket}`,
    branch: `board/${body.ticket}`,
    state: "working",
    started_at: new Date().toISOString(),
    ended_at: null,
  });
  terminals.set(id, terminal);
  return { run: id, terminal: info.address } satisfies FixtureRun;
}

const fixture = Bun.serve({
  hostname: "127.0.0.1",
  port: fixturePort(port),
  fetch: async (request) => {
    const url = new URL(request.url);
    const [, first, id, action] = url.pathname.split("/");
    if (first !== "runs") return new Response("not found", { status: 404 });
    if (id === undefined && request.method === "POST") {
      return Response.json(
        await startRun((await request.json()) as Parameters<typeof startRun>[0]),
      );
    }
    const terminal = id === undefined ? undefined : terminals.get(id);
    if (!terminal) return new Response("no such run", { status: 404 });
    if (action === undefined && request.method === "GET") {
      return Response.json({
        typed: [...terminal.typed],
        resizes: [...terminal.resizes],
      } satisfies FixtureTerminal);
    }
    if (action === "print" && request.method === "POST") {
      terminal.print(((await request.json()) as { text: string }).text);
      return Response.json({});
    }
    if (action === "exit" && request.method === "POST") {
      terminal.exit(0);
      return Response.json({});
    }
    return new Response("not found", { status: 404 });
  },
});

async function shutdown(): Promise<void> {
  nodes.stop();
  await chats.stop();
  await sync.stop();
  await settings.close();
  fixture.stop(true);
  proxy.stop();
  await seeder.stop();
  await server.stop();
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
  await rm(configDir, { recursive: true, force: true });
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
