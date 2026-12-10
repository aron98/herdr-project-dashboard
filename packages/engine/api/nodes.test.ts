import { afterEach, beforeEach, expect, test } from "bun:test";
import { type NodesResponse, NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { readyTransport } from "../runtime/fixtures.test-helpers.ts";
import { HcRuntime } from "../runtime/hc-runtime.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { DEFAULT_FEED_OPTIONS } from "./events.ts";
import type { Health } from "./health.ts";
import { apiRouter, createHandler } from "./server.ts";

const TOKEN = "test-token-0123456789";
const auth = { Authorization: `Bearer ${TOKEN}` };
const topology = Topology.fromConfig({
  nodes: { self: { roles: ["control", "worker"] }, "gpu-box": { roles: ["worker"] } },
});

let dir: string;
let store: Store;

beforeEach(async () => {
  dir = await tempDir();
  store = await Store.open({ dataDir: dir });
});
afterEach(async () => {
  await store.close();
  await removeDir(dir);
});

function handler(nodes?: NodesService) {
  return createHandler(
    apiRouter({ store, startedAt: new Date(), feed: DEFAULT_FEED_OPTIONS, nodes }),
    TOKEN,
  );
}

function nodesService(): NodesService {
  return new NodesService(topology, new HcRuntime(topology, { transport: readyTransport() }));
}

test("GET /v1/nodes checks the nodes and answers the view", async () => {
  const response = await handler(nodesService())(
    new Request("http://127.0.0.1/v1/nodes", { headers: auth }),
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as NodesResponse;
  expect(body.nodes.map((n) => [n.node, n.reachable, n.state])).toEqual([
    ["self", true, "connected"],
    ["gpu-box", false, "unreachable"],
  ]);
});

test("GET /v1/nodes serves the last check's readiness and keeps no result of its own", async () => {
  const nodes = nodesService();
  const handle = handler(nodes);
  const get = async () =>
    (await (
      await handle(new Request("http://127.0.0.1/v1/nodes", { headers: auth }))
    ).json()) as NodesResponse;
  const before = await get();
  // No check has looked at readiness yet, and the request starts none.
  expect(before.nodes.find((n) => n.node === "self")?.ready).toBeNull();
  expect(nodes.latest()).toBeUndefined();
  await nodes.check();
  const after = await get();
  expect(after.nodes.find((n) => n.node === "self")?.ready).toBe(
    nodes.latest()?.nodes.find((n) => n.node === "self")?.ready ?? null,
  );
});

test("GET /v1/nodes needs the token", async () => {
  const response = await handler(nodesService())(new Request("http://127.0.0.1/v1/nodes"));
  expect(response.status).toBe(401);
});

test("/v1/health lists the unreachable nodes of the last check", async () => {
  const nodes = nodesService();
  const handle = handler(nodes);
  const before = (await (
    await handle(new Request("http://127.0.0.1/v1/health", { headers: auth }))
  ).json()) as Health;
  expect(before.problems.unreachable_nodes).toEqual([]);
  // Regression (PR #100 review): before the first check, reachability is unknown, not fine.
  expect(before.node_reachability).toBe("unknown");
  expect(before.nodes_checked_at).toBeNull();
  await nodes.check();
  const after = (await (
    await handle(new Request("http://127.0.0.1/v1/health", { headers: auth }))
  ).json()) as Health;
  expect(after.status).toBe("degraded");
  expect(after.node_reachability).toBe("checked");
  expect(after.nodes_checked_at).toBeString();
  expect(after.problems.unreachable_nodes).toEqual([
    {
      node: "gpu-box",
      message:
        "machine gpu-box is unreachable: ssh: connect to host gpu-box port 22: No route to host",
    },
  ]);
});

test("without a nodes service there is no /v1/nodes", async () => {
  const response = await handler()(new Request("http://127.0.0.1/v1/nodes", { headers: auth }));
  expect(response.status).toBe(404);
});

test("POST /v1/nodes/check checks every node now, readiness included", async () => {
  const nodes = nodesService();
  const response = await handler(nodes)(
    new Request("http://127.0.0.1/v1/nodes/check", { method: "POST", headers: auth }),
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as NodesResponse;
  expect(nodes.latest()).toBeDefined();
  // Readiness is the check's, not "not checked yet".
  expect(body.nodes.find((n) => n.node === "self")?.ready).toBe(
    nodes.latest()?.nodes.find((n) => n.node === "self")?.ready ?? null,
  );
  expect(body.nodes.find((n) => n.node === "self")?.ready).not.toBeNull();
});

test("POST /v1/nodes/check isn't for run tokens", async () => {
  const run = { id: "r_1", kind: "implement", project: "dash", ticket: "DASH-1" };
  const handle = createHandler(
    apiRouter({ store, startedAt: new Date(), feed: DEFAULT_FEED_OPTIONS, nodes: nodesService() }),
    TOKEN,
    () => {},
    (t) => (t === "run-token" ? (run as never) : undefined),
  );
  const response = await handle(
    new Request("http://127.0.0.1/v1/nodes/check", {
      method: "POST",
      headers: { Authorization: "Bearer run-token" },
    }),
  );
  expect(response.status).toBe(403);
});
