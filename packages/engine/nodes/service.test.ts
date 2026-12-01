import { describe, expect, test } from "bun:test";
import { FakeTransport } from "../runtime/fixtures.test-helpers.ts";
import { HcRuntime } from "../runtime/hc-runtime.ts";
import { RuntimeError } from "../runtime/types.ts";
import { NodesService } from "./service.ts";
import { Topology } from "./topology.ts";

/** Machines as recorded in fixtures/calls.json: server connected, gpu-box unreachable, build-vm needs a login. */
const topology = Topology.fromConfig({
  nodes: {
    self: { roles: ["control", "worker"] },
    server: { roles: ["worker"], max_agents: 4 },
    "gpu-box": { roles: ["worker"] },
    "build-vm": { roles: ["worker"] },
    spare: { roles: ["worker"], runtime: "spare-box" },
    laptop: { roles: ["client"] },
  },
});
const NOW = new Date("2026-12-01T08:00:00.000Z");

function setup(transport = new FakeTransport()) {
  const runtime = new HcRuntime(topology, { transport });
  return { transport, service: new NodesService(topology, runtime, { now: () => NOW }) };
}

describe("check", () => {
  test("reports roles, reachability, running agents and SSH entries per node", async () => {
    const { service } = setup();
    const result = await service.check();
    expect(result.checked_at).toBe("2026-12-01T08:00:00.000Z");
    expect(result.running_agents_error).toBeNull();
    const byName = Object.fromEntries(result.nodes.map((n) => [n.node, n]));
    expect(byName.self).toEqual({
      node: "self",
      roles: ["control", "worker"],
      runtime: null,
      max_agents: null,
      reachable: true,
      state: "connected",
      message: null,
      // t1m has no run label, t8d has finished.
      running_agents: 0,
      ssh: null,
    });
    expect(byName.server).toEqual({
      node: "server",
      roles: ["worker"],
      runtime: "server",
      max_agents: 4,
      reachable: true,
      state: "connected",
      message: null,
      running_agents: 1,
      ssh: { host: "server", target: "dev@server", via: false },
    });
    expect(byName["gpu-box"]).toMatchObject({
      reachable: false,
      state: "unreachable",
      message:
        "machine gpu-box is unreachable: ssh: connect to host gpu-box port 22: No route to host",
      ssh: { host: "gpu-box", target: "ssh -J dev@homelab dev@gpu-box", via: true },
    });
    expect(byName["build-vm"]).toMatchObject({ reachable: false, state: "needs_login" });
    expect(byName["build-vm"]?.message).toContain("hc machine login build-vm");
    expect(byName.spare).toMatchObject({ reachable: false, state: "unknown", ssh: null });
    expect(byName.spare?.message).toContain("hc machine add spare-box");
    // A client node has no machine on the control node, but is listed with its roles.
    expect(byName.laptop?.roles).toEqual(["client"]);
  });

  test("unreachable lists what the last check found; before it, nothing", async () => {
    const { service } = setup();
    expect(service.unreachable()).toEqual([]);
    expect(service.latest()).toBeUndefined();
    await service.check();
    expect(service.unreachable().map((n) => n.node)).toEqual([
      "gpu-box",
      "build-vm",
      "spare",
      "laptop",
    ]);
  });

  test("when the control node's herdr-core doesn't answer, no node is reachable", async () => {
    const transport = new FakeTransport().reply(
      "machine.list",
      new RuntimeError("hc_missing", "can't run hc: not found"),
    );
    const { service } = setup(transport);
    const result = await service.check();
    expect(result.nodes.every((n) => !n.reachable && n.running_agents === null)).toBe(true);
    expect(result.running_agents_error).toContain("isn't answering");
    expect(result.nodes[0]?.message).toBe(
      "herdr-core on the control node isn't answering: can't run hc: not found",
    );
  });

  // Regression (PR #100 review): a failed listing is "unknown", not "no agents".
  test("a failed listing leaves reachability intact; running agents are null, with why", async () => {
    const errors: unknown[] = [];
    const transport = new FakeTransport().reply("terminal.list", new Error("boom"));
    const runtime = new HcRuntime(topology, { transport });
    const service = new NodesService(topology, runtime, { onError: (e) => errors.push(e) });
    const result = await service.check();
    expect(result.nodes.find((n) => n.node === "server")).toMatchObject({
      reachable: true,
      running_agents: null,
    });
    expect(result.nodes.every((n) => n.running_agents === null)).toBe(true);
    expect(result.running_agents_error).toBe("couldn't list the terminals: boom");
    expect(errors).toHaveLength(1);
  });

  // Regression (PR #100 review): concurrent checks share one run of hc, and
  // an older result never replaces a newer one.
  test("concurrent checks are coalesced into one", async () => {
    const { transport, service } = setup();
    const results = await Promise.all([service.check(), service.check(), service.check()]);
    expect(transport.calls.filter((c) => c.method === "machine.list")).toHaveLength(1);
    expect(transport.calls.filter((c) => c.method === "terminal.list")).toHaveLength(1);
    expect(results[1]).toBe(results[0]);
    expect(results[2]).toBe(results[0]);
    // Once it has landed, the next check runs afresh.
    await service.check();
    expect(transport.calls.filter((c) => c.method === "machine.list")).toHaveLength(2);
  });

  test("a later check replaces the earlier result", async () => {
    let clock = 0;
    const gates: (() => void)[] = [];
    const transport = new FakeTransport();
    const call = transport.call.bind(transport);
    transport.call = async (method, params, options) => {
      if (method === "machine.list") await new Promise<void>((r) => gates.push(r));
      return call(method, params, options);
    };
    const runtime = new HcRuntime(topology, { transport });
    const service = new NodesService(topology, runtime, { now: () => new Date(++clock * 1000) });
    const first = service.check();
    await Bun.sleep(0);
    gates.shift()?.();
    const firstResult = await first;
    const second = service.check();
    await Bun.sleep(0);
    gates.shift()?.();
    const secondResult = await second;
    expect(secondResult.checked_at > firstResult.checked_at).toBe(true);
    expect(service.latest()).toBe(secondResult);
  });

  test("start checks at once and then periodically, until stop", async () => {
    const { transport, service } = setup();
    service.start(20);
    await Bun.sleep(70);
    service.stop();
    const checks = transport.calls.filter((c) => c.method === "machine.list").length;
    expect(checks).toBeGreaterThanOrEqual(2);
    await Bun.sleep(50);
    expect(transport.calls.filter((c) => c.method === "machine.list").length).toBe(checks);
  });
});
