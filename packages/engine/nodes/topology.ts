/**
 * The graph of nodes (§4.3) as the global config declares it (`[nodes.*]`,
 * §12.1), and how node names map to herdr-core machines and terminal
 * addresses.
 */
import { type GlobalConfig, type NodeRole, SELF_NODE } from "@herdr-board/core";
import { RuntimeError, type TerminalAddress } from "../runtime/types.ts";

export interface NodeSpec {
  /** The node's name in the config. */
  name: string;
  roles: NodeRole[];
  /**
   * The machine's name in `hc machine ls` on the control node: `runtime`, or
   * the node's name. `undefined` for the control node, where the engine and
   * its herdr-core run.
   */
  machine: string | undefined;
  maxAgents: number | undefined;
  /** `engine_url`: the engine's URL as agents on this node reach it (§7.6). */
  engineUrl?: string | undefined;
}

/** The nodes when the config declares none: a single node (§4.3). */
const DEFAULT_NODES: NonNullable<GlobalConfig["nodes"]> = {
  [SELF_NODE]: { roles: ["control", "worker"] },
};

export class Topology {
  readonly nodes: readonly NodeSpec[];
  readonly control: NodeSpec;
  private readonly byName = new Map<string, NodeSpec>();
  private readonly byMachine = new Map<string, NodeSpec>();

  constructor(nodes: readonly NodeSpec[]) {
    const control = nodes.filter((n) => n.roles.includes("control"));
    if (control.length !== 1) {
      throw new Error(`exactly one node has the control role, found ${control.length}`);
    }
    this.nodes = nodes;
    this.control = control[0] as NodeSpec;
    for (const node of nodes) {
      this.byName.set(node.name, node);
      if (node.machine !== undefined) this.byMachine.set(node.machine, node);
    }
  }

  /** The topology a (validated) global config declares. */
  static fromConfig(config: GlobalConfig = {}): Topology {
    const declared = config.nodes ?? DEFAULT_NODES;
    const nodes = Object.entries(declared).map(([name, node]): NodeSpec => {
      const control = node.roles.includes("control");
      return {
        name,
        roles: [...node.roles],
        machine: control ? undefined : (node.runtime ?? name),
        maxAgents: node.max_agents,
        ...(node.engine_url ? { engineUrl: node.engine_url } : {}),
      };
    });
    return new Topology(nodes);
  }

  /** A node by name; `self` always names the control node. Throws `unknown_node`. */
  node(name: string): NodeSpec {
    const node = this.byName.get(name) ?? (name === SELF_NODE ? this.control : undefined);
    if (!node) throw new RuntimeError("unknown_node", `no node named ${name} in the config`);
    return node;
  }

  /** The node whose herdr-core machine this is; `undefined` for the control node's own. */
  nodeOfMachine(machine: string | undefined): NodeSpec | undefined {
    return machine === undefined ? this.control : this.byMachine.get(machine);
  }

  /**
   * Where a terminal runs: `t7` is on the control node, `gpu-box/t7` on the
   * machine `gpu-box`. Relayed addresses (`homelab/gpu-box/t7`) count as the
   * first machine's.
   */
  locate(address: TerminalAddress): { machine: string | undefined; node: string | undefined } {
    const slash = address.indexOf("/");
    const machine = slash === -1 ? undefined : address.slice(0, slash);
    return { machine, node: this.nodeOfMachine(machine)?.name };
  }
}
