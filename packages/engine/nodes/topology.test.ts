import { describe, expect, test } from "bun:test";
import { RuntimeError } from "../runtime/types.ts";
import { Topology } from "./topology.ts";

describe("Topology.fromConfig", () => {
  test("without nodes, the single node self is control and worker (§4.3)", () => {
    const topology = Topology.fromConfig({});
    expect(topology.nodes).toEqual([
      { name: "self", roles: ["control", "worker"], machine: undefined, maxAgents: undefined },
    ]);
    expect(topology.control.name).toBe("self");
  });

  test("a worker's machine is its runtime, or its name", () => {
    const topology = Topology.fromConfig({
      nodes: {
        self: { roles: ["control"] },
        "gpu-box": { roles: ["worker"], runtime: "gpu", max_agents: 4 },
        "build-vm": { roles: ["worker"] },
        laptop: { roles: ["client"] },
      },
    });
    expect(topology.node("gpu-box")).toEqual({
      name: "gpu-box",
      roles: ["worker"],
      machine: "gpu",
      maxAgents: 4,
    });
    expect(topology.node("build-vm").machine).toBe("build-vm");
    expect(topology.node("self").machine).toBeUndefined();
  });

  test("the control node runs locally even when it names a runtime", () => {
    const topology = Topology.fromConfig({
      nodes: { homelab: { roles: ["control", "worker"], runtime: "homelab" } },
    });
    expect(topology.node("homelab").machine).toBeUndefined();
  });

  test("self names the control node under any name", () => {
    const topology = Topology.fromConfig({ nodes: { homelab: { roles: ["control", "worker"] } } });
    expect(topology.node("self").name).toBe("homelab");
  });

  test("an unknown node is a RuntimeError unknown_node", () => {
    const topology = Topology.fromConfig({});
    expect(() => topology.node("gpu-box")).toThrow(RuntimeError);
    try {
      topology.node("gpu-box");
    } catch (error) {
      expect((error as RuntimeError).kind).toBe("unknown_node");
    }
  });

  test("exactly one control node", () => {
    expect(() => new Topology([])).toThrow("exactly one node has the control role, found 0");
  });
});

describe("locate", () => {
  const topology = Topology.fromConfig({
    nodes: {
      self: { roles: ["control", "worker"] },
      "gpu-box": { roles: ["worker"], runtime: "gpu" },
    },
  });

  test.each([
    ["t7", undefined, "self"],
    ["gpu/t7", "gpu", "gpu-box"],
    ["gpu/inner/t7", "gpu", "gpu-box"],
    ["elsewhere/t1", "elsewhere", undefined],
  ])("%s", (address, machine, node) => {
    expect(topology.locate(address)).toEqual({ machine, node });
  });
});

describe("replace", () => {
  test("takes a changed config in place and names the nodes to check", () => {
    const topology = Topology.fromConfig({
      nodes: {
        self: { roles: ["control", "worker"] },
        server: { roles: ["worker"] },
        spare: { roles: ["worker"], max_agents: 1 },
      },
    });
    const changed = topology.replace({
      nodes: {
        self: { roles: ["control", "worker"] },
        server: { roles: ["worker"], runtime: "server-2" },
        spare: { roles: ["worker"], max_agents: 3 },
        "gpu-box": { roles: ["worker"] },
      },
    });
    expect(changed).toEqual(["server", "gpu-box"]);
    expect(topology.node("spare").maxAgents).toBe(3);
    expect(topology.node("server").machine).toBe("server-2");
    expect(topology.nodes.map((n) => n.name)).toEqual(["self", "server", "spare", "gpu-box"]);
  });
});
