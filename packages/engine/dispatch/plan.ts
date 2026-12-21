/**
 * Planning runs (§9.1): the person's prompt becomes a run of the `planner`
 * profile in a worktree of its own, detached at the project's base, with
 * the prompt in `.board/request.md`. The planner submits a draft with
 * `board draft submit`.
 */
import {
  combineRequirements,
  grantedPermissions,
  type Project,
  type Run,
  resolveProfile,
  setsEnforced,
} from "@herdr-board/core";
import type { NodesResponse } from "../nodes/service.ts";
import type { NodeSpec } from "../nodes/topology.ts";
import type { TerminalInfo } from "../runtime/types.ts";
import { runCommand } from "../sandbox/omac.ts";
import type { Store } from "../store/store.ts";
import {
  type AccountRouting,
  AccountsExhaustedError,
  handoffOf,
  linkHandoff,
  requireAccount,
  routingRecord,
} from "./accounts.ts";
import { preparePlanCheckout } from "./checkout.ts";
import { capacityFor, placeTicket } from "./placement.ts";
import { renderTask } from "./prompts.ts";
import {
  checkSandbox,
  deliver,
  grantBridgeCode,
  newCredential,
  newRunId,
  nodeAliases,
  routedEnv,
  runEnv,
  runLabels,
  type StartRunOptions,
  type StartRunResult,
  storedCredential,
} from "./start.ts";

/** The profile planning runs use (§9.1, §12.1). */
export const PLANNER_PROFILE = "planner";

/** Why a planning run couldn't start; the API turns it into its error. */
export class PlanError extends Error {
  override readonly name = "PlanError";
  constructor(
    /** `node_unavailable` (503), `at_capacity` (409) or `accounts_exhausted` (409, §7.11). */
    readonly code: "node_unavailable" | "at_capacity" | "accounts_exhausted",
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface StartPlanOptions extends StartRunOptions {
  /** The latest node check (§7.3). */
  reachability: NodesResponse | undefined;
}

/**
 * What a planning run needs on its node (§7.3, §9.1): the project's
 * `[placement] requires` and the planner profile's `requires`.
 */
export function planRequirements(store: Store, project: Project): string[] {
  return combineRequirements(
    project.placement?.requires,
    resolveProfile(PLANNER_PROFILE, store.global, project)?.requires,
  );
}

/**
 * Starts a planning run for `prompt` (§9.1):
 *
 * 1. places it as a ticket without labels would go (§7.3): the project's
 *    `default_node`, else the global one, or, when that node lacks what the
 *    run needs ({@link planRequirements}), the first worker that has it;
 *    the node must be a reachable worker, else a {@link PlanError}
 *    `node_unavailable`;
 * 2. checks the project's `max_agents`, which planning runs count against,
 *    and the node's (§7.4), else a {@link PlanError} `at_capacity`;
 * 3. routes it to an account of the pool (§7.11), if there is one, at the
 *    tier `strong`, else a {@link PlanError} `accounts_exhausted`; records
 *    the run (`starting`) with its prompt, a new run token, and its
 *    account, model, effort and tier;
 * 4. prepares its worktree with `.board/request.md` and renders the task;
 * 5. starts the profile's command there, with the run's labels and
 *    environment, and delivers the task (§7.6).
 *
 * A failure after the run is recorded fails it with its `error`, which
 * raises `agent_stopped` (§11).
 */
export async function startPlanRun(
  options: StartPlanOptions,
  project: Project,
  prompt: string,
  /**
   * A hand-off (§7.11): the planning run that stopped at a usage limit, the
   * node it ran on, and the account already chosen; the new run plans the
   * same request there with the same profile. Placement and the limits were
   * checked by the caller.
   */
  handoff?: { from: Run; node: NodeSpec; routing?: AccountRouting },
): Promise<StartRunResult> {
  const { store, runtime, topology, now } = options;
  let node: NodeSpec;
  let chosen: string;
  if (handoff !== undefined) {
    node = handoff.node;
    chosen = node.name;
  } else {
    const placement = placeTicket(topology, store, project, { labels: [] }, options.reachability, {
      requires: planRequirements(store, project),
      hasRoom: (n) => capacityFor(store, topology, project, "plan", n) === true,
    });
    if (!placement.ok) {
      throw new PlanError(
        "node_unavailable",
        `can't plan on ${placement.node}: ${placement.message}`,
        {
          node: placement.node,
        },
      );
    }
    node = placement.node;
    chosen = placement.choice.node;
    const capacity = capacityFor(store, topology, project, "plan", node.name);
    if (capacity !== true) {
      throw new PlanError("at_capacity", `can't start a planning run: ${capacity}`, {
        project: project.slug,
        node: node.name,
      });
    }
  }
  const profileName = handoff?.from.profile ?? PLANNER_PROFILE;
  const resolved = resolveProfile(profileName, store.global, project);
  let routing: ReturnType<typeof requireAccount>;
  try {
    routing =
      handoff?.routing ??
      (resolved &&
        requireAccount(store, project, {
          kind: "plan",
          ticket: null,
          profile: resolved,
          now: now(),
          marks: options.accountMarks?.(),
        }));
  } catch (error) {
    if (!(error instanceof AccountsExhaustedError)) throw error;
    throw new PlanError("accounts_exhausted", `can't start a planning run: ${error.message}`, {
      project: project.slug,
      ...(error.until !== undefined ? { until: error.until } : {}),
    });
  }
  const credential = newCredential(resolved?.sandbox);
  const sandbox = resolved?.sandbox;
  let run: Run = await store.writeRun(
    {
      id: newRunId(store),
      kind: "plan",
      project: project.slug,
      ticket: null,
      profile: profileName,
      node: node.name,
      terminal: null,
      worktree: null,
      branch: null,
      state: "starting",
      prompt,
      ...routingRecord(routing),
      ...(handoff !== undefined ? { handed_off_from: handoff.from.id } : {}),
      started_at: now().toISOString(),
      ended_at: null,
      // Planning runs are read-only (§7.12).
      permissions: grantedPermissions("plan", undefined, project, setsEnforced(sandbox)),
    },
    storedCredential(credential),
  );
  if (handoff !== undefined) await linkHandoff(store, handoff.from, run);
  try {
    // A loopback engine URL fails a run on a worker (§7.6), as for implementation runs.
    const engineUrl =
      typeof options.engineUrl === "function" ? options.engineUrl(node) : options.engineUrl;
    const profile = routing?.profile ?? resolved;
    if (!profile) throw new Error(`no agent profile named ${profileName}`);
    const task = await renderTask(
      profile,
      {
        kind: "plan",
        ticket: null,
        project: { name: project.name },
        ...(handoff !== undefined ? { handoff: handoffOf(handoff.from) } : {}),
      },
      options.configDir,
    );
    await checkSandbox(runtime, profile, node.name);
    const checkout = await preparePlanCheckout(runtime, {
      node: node.name,
      aliases: nodeAliases(topology, node, chosen),
      project,
      run: run.id,
      worktreeRoot: store.global?.worktree_root,
      request: requestFile(prompt),
    });
    run = await store.updateRun(run.id, (current) => ({ ...current, worktree: checkout.worktree }));
    await grantBridgeCode(store, run, credential, now());
    const terminal: TerminalInfo = await runtime.start(
      node.name,
      runCommand(profile, task, checkout.worktree),
      {
        cwd: checkout.worktree,
        labels: runLabels(run),
        env: await routedEnv(runtime, node.name, routing, runEnv(run, credential, engineUrl, node)),
      },
    );
    run = await store.updateRun(run.id, (current) => ({
      ...current,
      terminal: terminal.address,
      state: current.state === "starting" ? "working" : current.state,
    }));
    const delivered = deliver(options, run, profile, task, terminal.address);
    return { started: true, run, delivered };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    run = await store.updateRun(run.id, (current) => ({
      ...current,
      state: "failed",
      ended_at: now().toISOString(),
      error: message,
    }));
    return { started: false, run, error: message };
  }
}

/** `.board/request.md`: the person's prompt under a heading (§9.1). */
export function requestFile(prompt: string): string {
  return `# Request\n\n${prompt.trim()}\n`;
}
