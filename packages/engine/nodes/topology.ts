/**
 * The graph of nodes (§4.3) as the global config declares it (`[nodes.*]`,
 * §12.1), and how node names map to herdr-core machines and terminal
 * addresses.
 */
import { type GlobalConfig, type NodeRole, parseGitAuthor, SELF_NODE } from "@herdr-board/core";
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
  /** `capabilities`: what the node offers runs (§4.3, §7.3); left out when it declares none. */
  capabilities?: string[] | undefined;
  /** `engine_url`: the engine's URL as agents on this node reach it (§7.6). */
  engineUrl?: string | undefined;
  /** `git_author`: the git identity of runs on this node (§7.6); its own git config's without one. */
  gitAuthor?: { name: string; email: string } | undefined;
}

/**
 * The environment that gives git commands on a node its configured
 * identity (`[nodes.<name>] git_author`, §7.6): `GIT_AUTHOR_*` and
 * `GIT_COMMITTER_*`. Empty without one.
 */
export function gitAuthorEnv(node: Pick<NodeSpec, "gitAuthor">): Record<string, string> {
  const author = node.gitAuthor;
  if (!author) return {};
  return {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email,
  };
}

/** The nodes when the config declares none: a single node (§4.3). */
const DEFAULT_NODES: NonNullable<GlobalConfig["nodes"]> = {
  [SELF_NODE]: { roles: ["control", "worker"] },
};

function nodeSpecs(config: GlobalConfig): NodeSpec[] {
  const declared = config.nodes ?? DEFAULT_NODES;
  return Object.entries(declared).map(([name, node]): NodeSpec => {
    const control = node.roles.includes("control");
    return {
      name,
      roles: [...node.roles],
      machine: control ? undefined : (node.runtime ?? name),
      maxAgents: node.max_agents,
      ...(node.capabilities && node.capabilities.length > 0
        ? { capabilities: [...node.capabilities] }
        : {}),
      ...(node.engine_url ? { engineUrl: node.engine_url } : {}),
      ...(node.git_author ? { gitAuthor: parseGitAuthor(node.git_author) } : {}),
    };
  });
}

export class Topology {
  private specs: readonly NodeSpec[] = [];
  private controlSpec!: NodeSpec;
  private byName = new Map<string, NodeSpec>();
  private byMachine = new Map<string, NodeSpec>();

  constructor(nodes: readonly NodeSpec[]) {
    this.set(nodes);
  }

  /** The nodes, in the config's order. */
  get nodes(): readonly NodeSpec[] {
    return this.specs;
  }

  /** The node with the control role. */
  get control(): NodeSpec {
    return this.controlSpec;
  }

  private set(nodes: readonly NodeSpec[]): void {
    const control = nodes.filter((n) => n.roles.includes("control"));
    if (control.length !== 1) {
      throw new Error(`exactly one node has the control role, found ${control.length}`);
    }
    const byName = new Map<string, NodeSpec>();
    const byMachine = new Map<string, NodeSpec>();
    for (const node of nodes) {
      byName.set(node.name, node);
      if (node.machine !== undefined) byMachine.set(node.machine, node);
    }
    this.specs = nodes;
    this.controlSpec = control[0] as NodeSpec;
    this.byName = byName;
    this.byMachine = byMachine;
  }

  /** The topology a (validated) global config declares. */
  static fromConfig(config: GlobalConfig = {}): Topology {
    return new Topology(nodeSpecs(config));
  }

  /**
   * Takes the nodes a changed global config declares (§12.5), in place, so
   * everything holding this topology sees them. Returns the names of the
   * nodes that were added or whose roles or runtime changed: they are
   * checked before runs start on them.
   */
  replace(config: GlobalConfig = {}): string[] {
    const next = nodeSpecs(config);
    const changed = next
      .filter((node) => {
        const before = this.byName.get(node.name);
        return (
          before === undefined ||
          before.machine !== node.machine ||
          before.roles.join(",") !== node.roles.join(",")
        );
      })
      .map((node) => node.name);
    this.set(next);
    return changed;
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
