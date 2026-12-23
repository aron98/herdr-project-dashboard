/** The small parts of a switch (spec §4.6): the gate, the probation and the clients it waits for. */
import { afterEach, describe, expect, test } from "bun:test";
import type { Run } from "@herdr-board/core";
import { WriteGate } from "../api/gate.ts";
import type { NodeContracts, NodesResponse, NodeView } from "../nodes/service.ts";
import { describeWaiting, waitingClients } from "./contracts.ts";
import { askSelf, probation, selfUrl } from "./probation.ts";

const servers: { stop(force?: boolean): unknown }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

test("the gate counts what is under way and refuses while it is closed", () => {
  const gate = new WriteGate();
  const leave = gate.enter();
  gate.close();
  expect(gate.inFlight).toBe(1);
  expect(() => gate.enter()).toThrow(expect.objectContaining({ status: 503, code: "updating" }));
  leave();
  leave();
  expect(gate.inFlight).toBe(0);
  gate.open();
  gate.enter()();
  expect(gate.inFlight).toBe(0);
});

describe("probation", () => {
  const signal = () => new AbortController().signal;

  test("is over once a check succeeded and the engine ran on", async () => {
    let tries = 0;
    const check = async () => {
      if (++tries < 3) throw new Error("not yet");
    };
    const startedAt = performance.now();
    const times = { withinMs: 5000, forMs: 40, pollMs: 1 };
    expect(await probation({ startedAt, check, signal: signal(), ...times })).toBeUndefined();
    expect(tries).toBe(3);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(35);
  });

  test("says what didn't answer when its time is up", async () => {
    const check = async () => {
      throw new Error("herdr-core doesn't answer");
    };
    const options = { startedAt: performance.now(), check, signal: signal() };
    expect(await probation({ ...options, withinMs: 20, forMs: 0, pollMs: 1 })).toBe(
      "herdr-core doesn't answer",
    );
  });

  test("ends when the engine stops", async () => {
    const ending = new AbortController();
    const over = probation({
      startedAt: performance.now(),
      check: async () => {},
      signal: ending.signal,
      forMs: 60_000,
    });
    setTimeout(() => ending.abort(), 5);
    await expect(over).rejects.toThrow();
  });

  test("the engine asks itself with the token; every address is asked on loopback", async () => {
    const seen: (string | null)[] = [];
    let status = 200;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        seen.push(`${new URL(request.url).pathname} ${request.headers.get("authorization")}`);
        return new Response("{}", { status });
      },
    });
    servers.push(server);
    await askSelf(new URL(`http://0.0.0.0:${server.port}/`), "secret");
    expect(seen).toEqual(["/v1/health Bearer secret"]);
    status = 401;
    await expect(askSelf(server.url, "other")).rejects.toThrow("401");
    server.stop(true);
    await expect(askSelf(server.url, "secret")).rejects.toThrow("doesn't answer");
    expect(selfUrl(new URL("https://[::]:7317/")).hostname).toBe("[::1]");
    expect(selfUrl(new URL("http://100.64.0.5:7317/")).hostname).toBe("100.64.0.5");
  });
});

describe("the clients a switch waits for", () => {
  const range = { contract: 4, min_contract: 3 };
  const view = (node: string, more: Partial<NodeView> = {}) =>
    ({ node, roles: ["worker"], runtime: node, reachable: true, ready: true, ...more }) as NodeView;
  const run = (node: string, more: Partial<Run> = {}) =>
    ({ id: "r_1", node, ticket: "DASH-1", state: "working", ...more }) as Run;
  const waiting = (nodes: NodeView[], contracts: Record<string, NodeContracts>, runs: Run[] = []) =>
    waitingClients(range, "0.14.0", {
      nodes: { nodes } as NodesResponse,
      contractsOf: (node) => contracts[node],
      runs,
    });

  test("none when every client is in range", () => {
    expect(waiting([view("gpu-box")], { "gpu-box": { board: 3, bridge: null } })).toBeUndefined();
  });

  test("while no node check has answered it can't be known, run or not", () => {
    for (const runs of [[], [run("gpu-box")]]) {
      const use = { nodes: undefined, contractsOf: () => undefined, runs };
      const found = waitingClients(range, "0.14.0", use);
      expect(found).toEqual({ workers: [], runs: [], unchecked: true });
      expect(describeWaiting("0.14.0", range, found as NonNullable<typeof found>)).toContain(
        "waits for the first check of the nodes",
      );
    }
  });

  test("a ready worker's board and bridge, each with what to do", () => {
    const found = waiting([view("gpu-box")], { "gpu-box": { board: 2, bridge: 2 } });
    expect(found?.workers.map((w) => [w.node, w.client, w.contract])).toEqual([
      ["gpu-box", "board", 2],
      ["gpu-box", "board-bridge", 2],
    ]);
    const text = describeWaiting("0.14.0", range, found as NonNullable<typeof found>);
    expect(text).toContain("board nodes setup --on");
    expect(text).toContain("rebuild the skill");
  });

  test("a worker that isn't ready only while it has a run", () => {
    const nodes = [view("gpu-box", { ready: false, reachable: false })];
    const contracts = { "gpu-box": { board: 2, bridge: null } };
    expect(waiting(nodes, contracts)).toBeUndefined();
    expect(waiting(nodes, contracts, [run("gpu-box", { state: "submitted" })])).toBeUndefined();
    expect(waiting(nodes, contracts, [run("gpu-box")])?.workers).toHaveLength(1);
    // Never looked at: it can't be known to be in range.
    expect(waiting(nodes, {}, [run("gpu-box")])?.workers[0]?.contract).toBeNull();
  });

  test("a run whose bridge is older than the one installed now, until it ends", () => {
    const contracts = { "gpu-box": { board: 4, bridge: 4 } };
    const old = run("gpu-box", { bridge_contract: 2 });
    expect(waiting([view("gpu-box")], contracts, [old])).toEqual({
      workers: [],
      runs: [{ run: "r_1", node: "gpu-box", ticket: "DASH-1", contract: 2 }],
    });
    expect(waiting([view("gpu-box")], contracts, [{ ...old, state: "submitted" }])).toBeUndefined();
  });

  test("not a node that takes no runs", () => {
    const control = view("self", { roles: ["control"], runtime: null });
    expect(waiting([control], { self: { board: 1, bridge: null } })).toBeUndefined();
  });
});
