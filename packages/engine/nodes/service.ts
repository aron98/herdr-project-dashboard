/**
 * Node reachability and the view `GET /v1/nodes` answers (§4.3, §13.3).
 *
 * The control node is reachable when its herdr-core answers. A worker is
 * reachable when the control node's herdr-core knows its machine and is
 * connected to it. Workers are reached through the control node's
 * herdr-core, so when that doesn't answer, no node is reachable.
 */
import type { NodeRole } from "@herdr-board/core";
import { type NodeRuntime, RuntimeError, type TerminalInfo } from "../runtime/types.ts";
import type { NodeSpec, Topology } from "./topology.ts";

/** The label every run terminal carries (§7.6). */
export const RUN_LABEL = "board.run";

export interface NodeReachability {
  node: string;
  reachable: boolean;
  /** herdr-core's word for the line: `connected`, `connecting`, `needs_login`, `unreachable`, or `unknown` for a machine it doesn't know. */
  state: string;
  /** Why it isn't reachable, and what to do; `null` when it is. */
  message: string | null;
}

/** What `board nodes connect` needs to set up the native path to a worker (§7.10). */
export interface SshEntry {
  /** The machine's name, used as the SSH host alias and in `hc machine add`. */
  host: string;
  /** How the control node reaches it: an SSH target, or a command when `via`. */
  target: string;
  via: boolean;
}

export interface NodeView extends NodeReachability {
  roles: NodeRole[];
  /** The machine in `hc machine ls` on the control node; `null` for the control node. */
  runtime: string | null;
  max_agents: number | null;
  /** Live run terminals (with a `board.run` label) on the node; `null` when they couldn't be listed. */
  running_agents: number | null;
  /** `null` for the control node, and for a worker the control node doesn't know. */
  ssh: SshEntry | null;
}

export interface NodesResponse {
  /** When reachability was last checked, ISO 8601. */
  checked_at: string;
  /** Why `running_agents` is `null`: listing the terminals failed. */
  running_agents_error: string | null;
  nodes: NodeView[];
}

export interface NodesServiceOptions {
  /** Clock, for tests. */
  now?: () => Date;
  /** Called with errors of the periodic check. Logs to stderr by default. */
  onError?: (error: unknown) => void;
}

export class NodesService {
  private last: NodesResponse | undefined;
  /** The check in flight; concurrent callers share it. */
  private inflight: Promise<NodesResponse> | undefined;
  /** Generations: a check's result replaces only an older one's. */
  private started = 0;
  private landed = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => Date;
  private readonly onError: (error: unknown) => void;

  constructor(
    readonly topology: Topology,
    private readonly runtime: NodeRuntime,
    options: NodesServiceOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.onError = options.onError ?? ((error) => console.error("node check:", error));
  }

  /**
   * Checks every node and returns the view. Never throws for an unreachable
   * node. While a check is in flight, callers get that check's result instead
   * of starting another (each check runs `hc` twice).
   */
  check(): Promise<NodesResponse> {
    if (this.inflight) return this.inflight;
    const generation = ++this.started;
    const run = this.run().then((result) => {
      if (generation > this.landed) {
        this.landed = generation;
        this.last = result;
      }
      return this.last ?? result;
    });
    this.inflight = run.finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async run(): Promise<NodesResponse> {
    const checkedAt = this.now().toISOString();
    let machines: Awaited<ReturnType<NodeRuntime["machines"]>>;
    let terminals: TerminalInfo[] = [];
    try {
      machines = await this.runtime.machines();
    } catch (error) {
      const message = `herdr-core on the control node isn't answering: ${describe(error)}`;
      return {
        checked_at: checkedAt,
        running_agents_error: message,
        nodes: this.topology.nodes.map((spec) =>
          view(
            spec,
            { node: spec.name, reachable: false, state: "unreachable", message },
            null,
            null,
          ),
        ),
      };
    }
    let agentsError: string | null = null;
    try {
      terminals = await this.runtime.list();
    } catch (error) {
      // Reachability is known; only the agent counts are missing.
      agentsError = `couldn't list the terminals: ${describe(error)}`;
      this.onError(error);
    }
    const byMachine = new Map(machines.map((m) => [m.name, m]));
    const running = new Map<string, number>();
    for (const t of terminals) {
      if (t.state !== "live" || t.node === undefined || !(RUN_LABEL in t.labels)) continue;
      running.set(t.node, (running.get(t.node) ?? 0) + 1);
    }
    const nodes = this.topology.nodes.map((spec): NodeView => {
      const count = agentsError === null ? (running.get(spec.name) ?? 0) : null;
      if (spec.machine === undefined) {
        return view(
          spec,
          { node: spec.name, reachable: true, state: "connected", message: null },
          count,
          null,
        );
      }
      const machine = byMachine.get(spec.machine);
      if (!machine) {
        return view(
          spec,
          {
            node: spec.name,
            reachable: false,
            state: "unknown",
            message: `herdr-core on the control node doesn't know machine ${spec.machine}; add it there with: hc machine add ${spec.machine}`,
          },
          count,
          null,
        );
      }
      const ssh: SshEntry = { host: machine.name, target: machine.target, via: machine.via };
      return view(spec, machineReachability(spec.name, machine), count, ssh);
    });
    return { checked_at: checkedAt, running_agents_error: agentsError, nodes };
  }

  /** The last check's result, or `undefined` before the first. Calls no `hc`. */
  latest(): NodesResponse | undefined {
    return this.last;
  }

  /** Unreachable nodes as of the last check, for `/v1/health`. */
  unreachable(): { node: string; message: string }[] {
    return (this.last?.nodes ?? [])
      .filter((n) => !n.reachable)
      .map((n) => ({ node: n.node, message: n.message ?? n.state }));
  }

  /** Checks now and then every `intervalMs` until {@link stop}. */
  start(intervalMs = 30_000): void {
    this.stop();
    const run = () => {
      this.check().catch(this.onError);
    };
    run();
    this.timer = setInterval(run, intervalMs);
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}

function machineReachability(
  node: string,
  machine: { name: string; state: string; why: string | null },
): NodeReachability {
  if (machine.state === "connected") {
    return { node, reachable: true, state: machine.state, message: null };
  }
  const why = machine.why ? `: ${machine.why}` : "";
  const message =
    machine.state === "needs_login"
      ? `machine ${machine.name} needs a login${why}; run on the control node: hc machine login ${machine.name}`
      : `machine ${machine.name} is ${machine.state.replace("_", " ")}${why}`;
  return { node, reachable: false, state: machine.state, message };
}

function view(
  spec: NodeSpec,
  reachability: NodeReachability,
  runningAgents: number | null,
  ssh: SshEntry | null,
): NodeView {
  return {
    ...reachability,
    roles: spec.roles,
    runtime: spec.machine ?? null,
    max_agents: spec.maxAgents ?? null,
    running_agents: runningAgents,
    ssh,
  };
}

function describe(error: unknown): string {
  if (error instanceof RuntimeError) return error.message;
  return error instanceof Error ? error.message : String(error);
}
