import { describe, expect, test } from "bun:test";
import { Topology } from "../nodes/topology.ts";
import { agentEngineUrl, isLoopback } from "./engine-url.ts";

const topology = Topology.fromConfig({
  nodes: {
    homelab: { roles: ["control", "worker"] },
    "gpu-box": { roles: ["worker"], engine_url: "https://homelab.example:7317/" },
    server: { roles: ["worker"] },
  },
});
const listenUrl = "http://127.0.0.1:7317";

describe("agentEngineUrl (§7.6)", () => {
  test("the node's engine_url, else public_url, else the listening address", () => {
    const publicUrl = "http://100.64.0.1:7317";
    expect(agentEngineUrl(topology, topology.node("gpu-box"), { publicUrl, listenUrl })).toBe(
      "https://homelab.example:7317",
    );
    expect(agentEngineUrl(topology, topology.node("server"), { publicUrl, listenUrl })).toBe(
      publicUrl,
    );
    expect(agentEngineUrl(topology, topology.control, { publicUrl, listenUrl })).toBe(publicUrl);
    expect(agentEngineUrl(topology, topology.control, { listenUrl })).toBe(listenUrl);
  });

  test("an advertised loopback URL is used as it is (a tunnel)", () => {
    expect(
      agentEngineUrl(topology, topology.node("server"), {
        publicUrl: "http://127.0.0.1:9000",
        listenUrl,
      }),
    ).toBe("http://127.0.0.1:9000");
  });

  test("a loopback listening address for another node than the control node is refused", () => {
    expect(() => agentEngineUrl(topology, topology.node("server"), { listenUrl })).toThrow(
      /agents on node server can't reach the engine at http:\/\/127\.0\.0\.1:7317.*\[nodes\.server\]/,
    );
  });
});

test("isLoopback", () => {
  for (const url of [
    "http://127.0.0.1:1",
    "http://127.1.2.3",
    "http://localhost:7317",
    "http://[::1]:7317",
  ]) {
    expect(isLoopback(url)).toBe(true);
  }
  for (const url of [
    "http://100.64.0.1:7317",
    "https://homelab.example",
    "http://10.0.0.2",
    "nope",
  ]) {
    expect(isLoopback(url)).toBe(false);
  }
});
