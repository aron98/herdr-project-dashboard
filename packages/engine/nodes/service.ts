/**
 * Node reachability and readiness, and the view `GET /v1/nodes` answers
 * (§4.3, §13.3).
 *
 * The control node is reachable when its herdr-core answers. A worker is
 * reachable when the control node's herdr-core knows its machine and is
 * connected to it. Workers are reached through the control node's
 * herdr-core, so when that doesn't answer, no node is reachable.
 *
 * A reachable node with the `worker` role is ready when the environment
 * herdr-core runs programs with there finds `board`, and git there has an
 * identity (unless the config gives the node one, `git_author`). Runs start
 * only on ready nodes.
 */
import {
  contractSkew,
  describeContractRange,
  LOGIN_STATES,
  type LoginState,
  type NodeRole,
  parseUtcOffset,
  parseVersionLine,
  versionOfOutput,
} from "@herdr-board/core";
import { ENGINE_CONTRACT, type EngineContract } from "../api/contract.ts";
import { type NodeRuntime, RuntimeError, type TerminalInfo } from "../runtime/types.ts";
import {
  BRIDGE_SCRIPT,
  bridgeContract,
  OMAC_SCRIPT,
  omacFacts,
  parseFacts,
} from "../sandbox/omac.ts";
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

/** Whether a reachable worker can take runs (§4.3). */
export interface NodeReadiness {
  /**
   * `true` when it can take runs, `false` when something it needs is
   * missing (`problems`); `null` when it wasn't checked: it isn't a worker,
   * or isn't reachable.
   */
  ready: boolean | null;
  /** What it lacks, and how to fix it; empty when ready or not checked. */
  problems: string[];
  /** What may cause trouble but doesn't hold runs back (a `board` of another version). */
  warnings: string[];
  /** `board --version` there; `null` when it wasn't found or not checked. */
  board_version: string | null;
  /**
   * The node's offset from UTC as `date +%z` prints it (`+0100`), the time
   * zone a usage limit's reset is read in (§7.11); left out when unknown.
   */
  utc_offset?: string;
  /** What the check could tell of its agents' logins (§4.7); left out when it couldn't look. */
  logins?: NodeLogin[];
  /** When readiness was checked, ISO 8601; left out when it wasn't. */
  readiness_at?: string;
}

/** An agent's login on a node, as `board nodes check` there sees it: never a credential. */
export interface NodeLogin {
  agent: string;
  state: LoginState;
  /** When the login was last stored there, when that can be told. */
  changed_at?: string;
}

/** The contracts the clients of agent runs on a node speak (§4.6). */
export interface NodeContracts {
  /** `board`'s; `null` when it isn't there or doesn't run. */
  board: number | null;
  /** The installed `board-bridge`'s; `null` when none is. */
  bridge: number | null;
}

export interface NodeView extends NodeReachability, NodeReadiness {
  roles: NodeRole[];
  /** The machine in `hc machine ls` on the control node; `null` for the control node. */
  runtime: string | null;
  max_agents: number | null;
  /** Live run terminals (with a `board.run` label) on the node; `null` when they couldn't be listed. */
  running_agents: number | null;
  /** `null` for the control node, and for a worker the control node doesn't know. */
  ssh: SshEntry | null;
  /**
   * Whether a check of the node, after a change to its settings or one asked
   * for (`POST /v1/nodes/check`), hasn't answered yet (§12.5, §13.3).
   */
  check_pending: boolean;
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
  /** How long a ready node's readiness is trusted before it is checked again, in ms (default 5 min). */
  readyTtlMs?: number;
  /** Called with errors of the periodic check. Logs to stderr by default. */
  onError?: (error: unknown) => void;
  /** What the workers' agents need, looked at by `board nodes check` there (§4.7). */
  agentCheck?: AgentCheck;
  /**
   * Whether a ready node must be looked at again at the next check, whatever
   * its age: a run there stands, or ended, at its agent's sign-in screen (§7.8).
   */
  lookAgain?: (node: string, last: NodeReadiness) => boolean;
  /**
   * Called when a check after a node's change, or one asked for, starts and
   * when it ends, so the change feed can name it (`nodes`, §13.1).
   */
  onChecking?: () => void;
  /** Called after every check that answered; an update may wait for it (§4.6). */
  onChecked?: () => void;
  /**
   * Whether a `sandbox = "omac"` profile can run on the node (§7.9): the
   * check then also looks for what omac runs need there, and lists what's
   * missing among the node's warnings. Never, by default.
   */
  omac?: (spec: NodeSpec) => boolean;
  /**
   * The account pool's `env` values that are paths (§7.11): the check looks
   * for each on every worker and lists a missing one among its warnings.
   * None by default.
   */
  accountPaths?: () => readonly AccountPath[];
}

/** An account's `env` value that names a folder (§7.11), such as `~/.claude-company`. */
export interface AccountPath {
  account: string;
  name: string;
  value: string;
}

/** The global config's `worktree_root` and its agents' commands, for `board nodes check`. */
export interface AgentCheck {
  worktreeRoot: string;
  agents: string[];
}

/** How far a worker's clock may be off the control node's before it is a warning, in s. */
export const CLOCK_SKEW_S = 60;

export class NodesService {
  private last: NodesResponse | undefined;
  /** The check in flight; concurrent callers share it. */
  private inflight: Promise<NodesResponse> | undefined;
  /** Whether the check in flight checks every node's readiness afresh. */
  private inflightFresh = false;
  /** A fresh check waiting for a check in flight that isn't fresh. */
  private freshNext: Promise<NodesResponse> | undefined;
  /** Generations: a check's result replaces only an older one's. */
  private started = 0;
  private landed = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  /** The last readiness check of each node, by name; a node not ready is checked every time. */
  private readonly readiness = new Map<string, { at: number; result: NodeReadiness }>();
  /**
   * The contracts of each node's clients as last read. Kept when the node
   * becomes unreachable: its runs go on with the clients it has (§4.6).
   */
  private readonly contracts = new Map<string, NodeContracts>();
  private readonly onChecked: () => void;
  private readonly readyTtlMs: number;
  private readonly now: () => Date;
  private readonly onError: (error: unknown) => void;
  private readonly agentCheck: AgentCheck | undefined;
  private readonly onChecking: () => void;
  /** Nodes being checked after a change or on request, with how many such checks wait. */
  private readonly pending = new Map<string, number>();
  private readonly omac: (spec: NodeSpec) => boolean;
  private readonly lookAgain: (node: string, last: NodeReadiness) => boolean;
  private readonly accountPaths: () => readonly AccountPath[];

  constructor(
    readonly topology: Topology,
    private readonly runtime: NodeRuntime,
    options: NodesServiceOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.readyTtlMs = options.readyTtlMs ?? 5 * 60_000;
    this.onError = options.onError ?? ((error) => console.error("node check:", error));
    this.agentCheck = options.agentCheck;
    this.onChecking = options.onChecking ?? (() => {});
    this.onChecked = options.onChecked ?? (() => {});
    this.omac = options.omac ?? (() => false);
    this.lookAgain = options.lookAgain ?? (() => false);
    this.accountPaths = options.accountPaths ?? (() => []);
  }

  /**
   * Each node's offset from UTC in minutes, as its last check read it
   * (§7.11); `undefined` before a check has.
   */
  utcOffset(node: string): number | undefined {
    const offset = this.readiness.get(node)?.result.utc_offset;
    return offset ? parseUtcOffset(offset) : undefined;
  }

  /** The contracts of a node's clients as last read; `undefined` before a check has (§4.6). */
  contractsOf(node: string): NodeContracts | undefined {
    return this.contracts.get(node);
  }

  /**
   * Checks `names` afresh, readiness included, after their settings changed
   * (§12.5): until that check has answered they are `check_pending`, and
   * {@link latest} leaves them out, so no run starts on them. A check already
   * in flight started before the change, so a new one follows it.
   */
  async recheck(names: readonly string[]): Promise<NodesResponse | undefined> {
    if (names.length === 0) return undefined;
    this.markPending(names);
    try {
      await this.inflight?.catch(() => {});
      // Readiness from before the change, the check in flight's included, doesn't count.
      for (const name of names) this.readiness.delete(name);
      await this.check();
    } finally {
      this.unmarkPending(names);
    }
    return this.withPending(this.last);
  }

  /**
   * `POST /v1/nodes/check` (§13.3, `board doctor`): checks every node
   * afresh, readiness included ({@link check} with `fresh`), and answers
   * the view `GET /v1/nodes` would once it has ended. Meanwhile every node
   * is `check_pending`.
   */
  async checkNow(): Promise<NodesResponse> {
    const names = this.topology.nodes.map((n) => n.name);
    this.markPending(names);
    try {
      await this.check({ fresh: true });
    } finally {
      this.unmarkPending(names);
    }
    return this.current();
  }

  /** The nodes being checked after a change or on request. */
  checking(): string[] {
    return [...this.pending.keys()];
  }

  private markPending(names: readonly string[]): void {
    for (const name of names) this.pending.set(name, (this.pending.get(name) ?? 0) + 1);
    this.onChecking();
  }

  private unmarkPending(names: readonly string[]): void {
    for (const name of names) {
      const left = (this.pending.get(name) ?? 1) - 1;
      if (left > 0) this.pending.set(name, left);
      else this.pending.delete(name);
    }
    this.onChecking();
  }

  /** A response with each node's `check_pending` as it is now. */
  private withPending(response: NodesResponse | undefined): NodesResponse | undefined {
    if (!response) return undefined;
    return {
      ...response,
      nodes: response.nodes.map((n) => ({ ...n, check_pending: this.pending.has(n.node) })),
    };
  }

  /**
   * Checks every node and returns the view. Never throws for an unreachable
   * node. While a check is in flight, callers get that check's result instead
   * of starting another (each check runs `hc` twice).
   *
   * `fresh` (`POST /v1/nodes/check`, `board doctor`): ready nodes are checked
   * again too, instead of serving readiness from the last check. A check in
   * flight that may have used cached readiness isn't joined: the fresh one
   * starts after it, and fresh callers meanwhile share that one.
   */
  check(options: { fresh?: boolean } = {}): Promise<NodesResponse> {
    if (options.fresh && this.inflight !== undefined && !this.inflightFresh) {
      this.freshNext ??= this.inflight
        .then(
          () => undefined,
          () => undefined,
        )
        .then(() => {
          this.freshNext = undefined;
          return this.check({ fresh: true });
        });
      return this.freshNext;
    }
    if (this.inflight) return this.inflight;
    if (options.fresh) this.readiness.clear();
    this.inflightFresh = options.fresh === true;
    const generation = ++this.started;
    const run = this.run("check").then((result) => {
      if (generation > this.landed) {
        this.landed = generation;
        this.last = result;
      }
      this.onChecked();
      return this.last ?? result;
    });
    this.inflight = run.finally(() => {
      this.inflight = undefined;
      this.inflightFresh = false;
    });
    return this.inflight;
  }

  /**
   * The view `GET /v1/nodes` answers: reachability and running agents
   * asked afresh (two quick `hc` calls), readiness as the last check found
   * it, so a request never waits for a worker's readiness check (up to
   * 30 s when it hangs). A reachable worker no check has looked at yet is
   * `ready: null`. Neither starts a check nor changes {@link latest}.
   */
  async current(): Promise<NodesResponse> {
    return this.withPending(await this.run("cached")) as NodesResponse;
  }

  /** `check` checks readiness where due and keeps what it found; `cached` only reads it. */
  private async run(mode: "check" | "cached"): Promise<NodesResponse> {
    const ready = (spec: NodeSpec): Promise<NodeReadiness> =>
      mode === "check" ? this.ready(spec) : Promise.resolve(this.cachedReadiness(spec));
    const forget = (name: string) => {
      if (mode === "check") this.readiness.delete(name);
    };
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
            NOT_CHECKED,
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
    const nodes = await Promise.all(
      this.topology.nodes.map(async (spec): Promise<NodeView> => {
        const count = agentsError === null ? (running.get(spec.name) ?? 0) : null;
        if (spec.machine === undefined) {
          const reachability = {
            node: spec.name,
            reachable: true,
            state: "connected",
            message: null,
          };
          return view(spec, reachability, await ready(spec), count, null);
        }
        const machine = byMachine.get(spec.machine);
        if (!machine) {
          forget(spec.name);
          return view(
            spec,
            {
              node: spec.name,
              reachable: false,
              state: "unknown",
              message: `herdr-core on the control node doesn't know machine ${spec.machine}; add it there with: hc machine add ${spec.machine}`,
            },
            NOT_CHECKED,
            count,
            null,
          );
        }
        const ssh: SshEntry = { host: machine.name, target: machine.target, via: machine.via };
        const reachability = machineReachability(spec.name, machine);
        if (!reachability.reachable) {
          // Checked afresh once it is back: it may have changed meanwhile.
          forget(spec.name);
          return view(spec, reachability, NOT_CHECKED, count, ssh);
        }
        return view(spec, reachability, await ready(spec), count, ssh);
      }),
    );
    return { checked_at: checkedAt, running_agents_error: agentsError, nodes };
  }

  /**
   * Whether a reachable node can take runs: checked on the node unless it
   * was found ready within the last `readyTtlMs` with its agents signed in. A node without the
   * `worker` role isn't checked.
   */
  private async ready(spec: NodeSpec): Promise<NodeReadiness> {
    if (!spec.roles.includes("worker")) return NOT_CHECKED;
    const now = this.now().getTime();
    const cached = this.readiness.get(spec.name);
    if (
      cached?.result.ready === true &&
      now - cached.at < this.readyTtlMs &&
      !cached.result.logins?.some((l) => l.state === "expired") &&
      !this.lookAgain(spec.name, cached.result)
    ) {
      return cached.result;
    }
    const found = await checkReadiness(this.runtime, spec, {
      now: this.now,
      omac: this.omac(spec),
      accountPaths: this.accountPaths(),
      onContracts: (contracts) => this.contracts.set(spec.name, contracts),
      ...(this.agentCheck ? { agentCheck: this.agentCheck } : {}),
    });
    const result = { ...found, readiness_at: new Date(now).toISOString() };
    this.readiness.set(spec.name, { at: now, result });
    return result;
  }

  /** A reachable node's readiness as the last check found it; not checked when none has. */
  private cachedReadiness(spec: NodeSpec): NodeReadiness {
    if (!spec.roles.includes("worker")) return NOT_CHECKED;
    return this.readiness.get(spec.name)?.result ?? NOT_CHECKED;
  }

  /**
   * The last check's result, or `undefined` before the first. Calls no `hc`.
   * Nodes being checked after a change are left out until that check has
   * answered: to placement they are nodes no check has seen yet (§12.5).
   */
  latest(): NodesResponse | undefined {
    const last = this.last;
    // Every node's check_pending is false as a check made it.
    if (!last || this.pending.size === 0) return last;
    const response = this.withPending(last) as NodesResponse;
    return { ...response, nodes: response.nodes.filter((n) => !n.check_pending) };
  }

  /** Nodes that can't take runs as of the last check, unreachable or not ready, for `/v1/health`. */
  unreachable(): { node: string; message: string }[] {
    return (this.last?.nodes ?? [])
      .filter((n) => !canTakeRuns(n))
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

/** Whether a node, as a check saw it, can take runs: reachable, and not found unready (§4.3). */
export function canTakeRuns(node: Pick<NodeView, "reachable" | "ready">): boolean {
  return node.reachable && node.ready !== false;
}

const NOT_CHECKED: NodeReadiness = { ready: null, problems: [], warnings: [], board_version: null };

/** The argument that names the readiness check in `exec` calls (its `$0`). */
export const READINESS_CHECK = "board-node-check";

/**
 * Looks for what runs need on the node, with the environment herdr-core
 * runs programs with there: `board` on the `PATH` (and that it runs), and
 * git's `user.name` and `user.email` unless `$1` is `skip-git`; the clock
 * (`clock=`, seconds since 1970); and with `$2` (`worktree_root`) and `$3`
 * (agent commands, comma-separated), what `board nodes check` finds there
 * (`agent_check=`, its JSON; an older `board` without it prints nothing).
 * Prints one `key=value` line per finding; `problem=` lines hold runs back, and
 * output with neither a `problem=` nor a `board_version=` line means the
 * check didn't run as it should, so the node isn't ready either.
 */
const READINESS_SCRIPT = `if b=$(command -v board 2>/dev/null); then
  if v=$("$b" --version 2>&1); then
    printf 'board_version=%s\\n' "$(printf '%s' "$v" | head -n 1)"
  else
    printf 'problem=board_broken\\nboard_path=%s\\nboard_error=%s\\n' "$b" "$(printf '%s' "$v" | tail -n 1)"
  fi
else
  echo problem=board_missing
fi
if [ "$1" != skip-git ]; then
  n=$(git config --get user.name 2>/dev/null)
  e=$(git config --get user.email 2>/dev/null)
  if [ -z "$n" ] || [ -z "$e" ]; then echo problem=git_identity; fi
fi
echo "clock=$(date +%s)"
echo "utc_offset=$(date +%z)"
if [ -n "$b" ] && [ -n "$2" ]; then
  c=$("$b" --json nodes check --worktree-root "$2" --agent "$3" 2>/dev/null | tail -n 1)
  case "$c" in "{"*) printf 'agent_check=%s\\n' "$c" ;; esac
fi
`;

/**
 * Checks on the node whether it can take runs (§4.3): `board` must be on
 * the `PATH` herdr-core runs programs with there and run, and git must have
 * an identity, unless the node's `git_author` gives runs one. A `board` of
 * another version than the engine's is a warning, one of a contract the
 * engine doesn't serve a problem (§4.6). A check that can't run is a problem
 * too, so no run starts on a node nobody could look at.
 */
export async function checkReadiness(
  runtime: NodeRuntime,
  spec: NodeSpec,
  options: {
    now?: () => Date;
    agentCheck?: AgentCheck;
    omac?: boolean;
    accountPaths?: readonly AccountPath[];
    /** The engine's version and contract range; this build's by default. */
    contract?: EngineContract;
    /** Told the contracts of the clients found there, when the check ran. */
    onContracts?: (contracts: NodeContracts) => void;
  } = {},
): Promise<NodeReadiness> {
  const engine = options.contract ?? ENGINE_CONTRACT;
  const paths = options.accountPaths ?? [];
  const script = `${READINESS_SCRIPT}${accountPathsScript(paths)}${options.omac ? OMAC_SCRIPT : BRIDGE_SCRIPT}`;
  const argv = ["sh", "-c", script, READINESS_CHECK];
  const agents = options.agentCheck?.agents.filter((a) => a !== "") ?? [];
  if (spec.gitAuthor) argv.push("skip-git");
  if (options.agentCheck && agents.length > 0) {
    if (!spec.gitAuthor) argv.push("git");
    argv.push(options.agentCheck.worktreeRoot, [...new Set(agents)].join(","));
  }
  const asked = (options.now ?? (() => new Date()))().getTime();
  let output: string;
  try {
    const result = await runtime.exec(spec.name, argv, { timeoutSeconds: 30 });
    if (result.code !== 0 || result.timedOut) {
      const why = result.timedOut
        ? "it timed out"
        : (result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`).slice(
            0,
            500,
          );
      return notReady([`couldn't check node ${spec.name}: ${why}`]);
    }
    output = result.stdout;
  } catch (error) {
    return notReady([`couldn't check node ${spec.name}: ${describe(error)}`]);
  }
  const facts = parseFacts(output);
  const found = new Set<string>();
  for (const line of output.split("\n")) {
    if (line.startsWith("problem=")) found.add(line.slice("problem=".length).trim());
  }
  if (!facts.has("board_version") && found.size === 0) {
    // The script always prints one of them: what came back isn't its answer.
    const said = output.trim().slice(0, 200);
    return notReady([
      `couldn't check node ${spec.name}: the check printed ${said ? `only: ${said}` : "nothing"}`,
    ]);
  }
  const problems: string[] = [];
  // The control node has no SSH host to set up over: board goes on it by hand.
  const control = spec.machine === undefined;
  const fix = control
    ? "install board on the control machine itself, on that PATH (a release's board binary, or one from bun run build:binaries; spec §4.3)"
    : "run: board nodes setup --on <its ssh host> (spec §4.3)";
  if (found.has("board_missing")) {
    problems.push(
      `board isn't on the PATH herdr-core runs agents with on ${spec.name}, so its agents couldn't submit; ${fix}`,
    );
  }
  if (found.has("board_broken")) {
    problems.push(
      `board on ${spec.name} (${facts.get("board_path") ?? "board"}) doesn't run: ${facts.get("board_error") || "it failed"}; ${fix}`,
    );
  }
  if (found.has("git_identity")) {
    problems.push(
      `git on ${spec.name} has no identity (user.name and user.email), so its agents' commits would fail; set them there with git config --global, or give the node one: [nodes.${spec.name}] git_author = "Name <email>"`,
    );
  }
  const line = facts.get("board_version") || null;
  const parsed = line === null ? undefined : parseVersionLine(line);
  const version = line === null ? null : versionOfOutput(line);
  options.onContracts?.({ board: parsed?.contract ?? null, bridge: bridgeContract(facts) });
  const warnings: string[] = [];
  const skew = parsed === undefined ? undefined : contractSkew(parsed.contract, engine);
  if (parsed !== undefined && skew !== undefined) {
    problems.push(
      `board on ${spec.name} is version ${parsed.version} (contract ${parsed.contract}), ` +
        `${skew === "client_old" ? "older" : "newer"} than the engine ${engine.version} serves ` +
        `(contract ${describeContractRange(engine)}), so its agents couldn't submit; ` +
        `${control ? "install a board that matches the engine on the control machine (a release's board binary, or one from bun run build:binaries)" : "run: board nodes setup --on <its ssh host>"} (spec §4.6)`,
    );
  } else if (version !== null && version !== engine.version) {
    warnings.push(
      `board on ${spec.name} is version ${version}, the engine ${engine.version}; update it ${control ? "on the control machine" : "with board nodes setup"}`,
    );
  }
  const clock = Number(facts.get("clock"));
  if (facts.has("clock") && Number.isFinite(clock)) {
    const skew = Math.round(clock - asked / 1000);
    if (Math.abs(skew) > CLOCK_SKEW_S) {
      warnings.push(
        `the clock on ${spec.name} is ${Math.abs(skew)} s ${skew > 0 ? "ahead of" : "behind"} the control node's, and agents on signed connections (Amazon Bedrock) fail with a skewed clock; turn on time sync there (timedatectl set-ntp true, or Date & Time settings on macOS)`,
      );
    }
  }
  for (const finding of agentFindings(facts.get("agent_check"))) {
    warnings.push(`on ${spec.name}: ${finding}`);
  }
  if (options.omac) {
    // Missing omac pieces don't hold back unsandboxed runs (§7.9).
    const omac = omacFacts(spec.name, facts, engine);
    if (omac === undefined) {
      warnings.push(
        `couldn't check ${spec.name} for the omac sandbox; its omac runs may fail (§7.9)`,
      );
    } else {
      for (const problem of omac.problems) warnings.push(`omac runs can't start: ${problem}`);
    }
  }
  for (const index of missingEnv(output)) {
    const path = paths[Number(index)];
    if (path === undefined) continue;
    warnings.push(
      `the account ${path.account}'s ${path.name} names ${path.value}, which doesn't exist on ${spec.name}: its runs there would start logged out, or on the node's default account (§7.11)`,
    );
  }
  const offset = facts.get("utc_offset");
  const logins = agentLogins(facts.get("agent_check"));
  return {
    ready: problems.length === 0,
    problems,
    warnings,
    board_version: version,
    ...(offset !== undefined && parseUtcOffset(offset) !== undefined ? { utc_offset: offset } : {}),
    ...(logins.length > 0 ? { logins } : {}),
  };
}

/** The indexes of the `missing_env=` lines (several may appear). */
function missingEnv(output: string): string[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("missing_env="))
    .map((line) => line.slice("missing_env=".length).trim());
}

/** A shell word that is `text` verbatim. */
function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/**
 * Shell lines that print `missing_env=<index>` for each account path that
 * doesn't exist on the node (§7.11), a leading `~` read as the node's home.
 */
function accountPathsScript(paths: readonly AccountPath[]): string {
  return paths
    .map(({ value }, index) => {
      const path =
        value === "~"
          ? '"$HOME"'
          : value.startsWith("~/")
            ? `"$HOME"${shellQuote(value.slice(1))}`
            : shellQuote(value);
      return `[ -e ${path} ] || echo missing_env=${index}\n`;
    })
    .join("");
}

/** The problems `board nodes check` found, from its JSON; none when it printed none. */
function agentFindings(json: string | undefined): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as { findings?: { ok?: unknown; message?: unknown }[] };
    return (parsed.findings ?? [])
      .filter((f) => f.ok === false && typeof f.message === "string")
      .map((f) => f.message as string);
  } catch {
    return [];
  }
}

/** What `board nodes check` could tell of each agent's login; none from an older `board`. */
function agentLogins(json: string | undefined): NodeLogin[] {
  if (!json) return [];
  let findings: unknown;
  try {
    findings = (JSON.parse(json) as { findings?: unknown }).findings;
  } catch {
    return [];
  }
  if (!Array.isArray(findings)) return [];
  return findings.flatMap((finding): NodeLogin[] => {
    const { check, login } = (finding ?? {}) as {
      check?: unknown;
      login?: { state?: unknown; changed_at?: unknown };
    };
    if (typeof check !== "string" || !check.startsWith("login ")) return [];
    const state = LOGIN_STATES.find((s) => s === login?.state);
    const agent = check.slice("login ".length).split("/").at(-1);
    if (state === undefined || !agent) return [];
    const changed = login?.changed_at;
    return [
      {
        agent,
        state,
        ...(typeof changed === "string" && Number.isFinite(Date.parse(changed))
          ? { changed_at: changed }
          : {}),
      },
    ];
  });
}

function notReady(problems: string[]): NodeReadiness {
  return { ready: false, problems, warnings: [], board_version: null };
}

function view(
  spec: NodeSpec,
  reachability: NodeReachability,
  readiness: NodeReadiness,
  runningAgents: number | null,
  ssh: SshEntry | null,
): NodeView {
  const message =
    reachability.message ??
    (readiness.ready === false ? `not ready: ${readiness.problems.join("; ")}` : null);
  return {
    ...reachability,
    message,
    ...readiness,
    roles: spec.roles,
    runtime: spec.machine ?? null,
    max_agents: spec.maxAgents ?? null,
    running_agents: runningAgents,
    ssh,
    check_pending: false,
  };
}

function describe(error: unknown): string {
  if (error instanceof RuntimeError) return error.message;
  return error instanceof Error ? error.message : String(error);
}
