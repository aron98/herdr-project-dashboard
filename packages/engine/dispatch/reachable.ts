/** Which nodes herdr-core can tell about now (§4.3). */
import type { Topology } from "../nodes/topology.ts";
import type { NodeRuntime } from "../runtime/types.ts";

/**
 * The nodes whose terminals can be listed now: the control node, and
 * workers whose machine herdr-core is connected to. A listing of any other
 * worker answers from what herdr-core last heard of it, or nothing, so its
 * runs can't be judged by it (spike S3). Without the machines' states, only
 * the control node's can.
 */
export async function reachableNodes(
  runtime: NodeRuntime,
  topology: Topology,
  nodes: Iterable<string>,
): Promise<string[]> {
  let states: Map<string, string> | undefined;
  const reachable: string[] = [];
  for (const name of new Set(nodes)) {
    let machine: string | undefined;
    try {
      machine = topology.node(name).machine;
    } catch {
      continue; // A node the config no longer has.
    }
    if (machine === undefined) {
      reachable.push(name);
      continue;
    }
    if (states === undefined) {
      try {
        states = new Map((await runtime.machines()).map((m) => [m.name, m.state]));
      } catch {
        states = new Map();
      }
    }
    if (states.get(machine) === "connected") reachable.push(name);
  }
  return reachable;
}
