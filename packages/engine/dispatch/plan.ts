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
  type ResolvedProfile,
  type Run,
  resolveProfile,
  setsEnforced,
} from "@herdr-board/core";
import type { NodesResponse } from "../nodes/service.ts";
import type { NodeSpec } from "../nodes/topology.ts";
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
import { type SignedOut, signedOutFor } from "./sign-in.ts";
import {
  checkSandbox,
  deliver,
  endStart,
  grantBridgeCode,
  launch,
  newCredential,
  newRunId,
  nodeAliases,
  promptPermissions,
  routedEnv,
  runEnv,
  type StartRunOptions,
  type StartRunResult,
  storedCredential,
  whileDue,
} from "./start.ts";

/** The profile planning runs use (§9.1, §12.1). */
export const PLANNER_PROFILE = "planner";

/** Why a planning or chat (§9.3) run couldn't start; the API turns it into its error. */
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

/** A {@link PlanError} `node_unavailable`: the run's agent is signed out on its node (§7.8). */
export class SignedOutError extends PlanError {}

export interface StartPlanOptions extends StartRunOptions {
  /** `false` for the person's restart, which what a run saw doesn't hold (§7.8). */
  bySeen?: boolean;
  /** The latest node check (§7.3). */
  reachability: NodesResponse | undefined;
}

/**
 * What a planning (§9.1) or chat run (§9.3) needs on its node (§7.3): the
 * project's `[placement] requires` and its profile's `requires`.
 */
export function planRequirements(
  store: Store,
  project: Project,
  profile: string = PLANNER_PROFILE,
): string[] {
  return combineRequirements(
    project.placement?.requires,
    resolveProfile(profile, store.global, project)?.requires,
  );
}

/** The kinds of run that belong to a project, not a ticket, and how their refusals name them. */
const PROJECT_RUNS = {
  plan: { on: "can't plan on", start: "can't start a planning run" },
  chat: { on: "can't chat on", start: "can't start the chat" },
} as const;

type ProjectRunOptions = Pick<
  StartPlanOptions,
  "store" | "now" | "accountMarks" | "topology" | "reachability" | "bySeen"
>;

/** Whether the agent of a run without a ticket is signed out on `node` (§7.8). */
function projectRunSignedOut(
  options: ProjectRunOptions,
  project: Project,
  kind: "plan" | "chat",
  profile: string,
  node: string,
): SignedOut | undefined {
  return signedOutFor(
    options,
    project,
    {
      kind,
      ticket: null,
      profile,
      node,
      now: options.now(),
      marks: options.accountMarks?.(),
    },
    options.bySeen === undefined ? {} : { bySeen: options.bySeen },
  );
}

/**
 * Where a run without a ticket goes (§7.3): as a ticket without labels, the
 * project's `default_node`, else the global one, or, when that node lacks
 * what the run needs ({@link planRequirements}), the first worker that has
 * it, one where its agent isn't signed out first (§7.8). The project's and the node's `max_agents` hold for it (§7.4). Throws a
 * {@link PlanError}: `node_unavailable` unless the node is a reachable, ready
 * worker, `at_capacity` when it or the project is full.
 */
export function placeProjectRun(
  options: ProjectRunOptions,
  project: Project,
  kind: "plan" | "chat",
  profile: string,
): { node: NodeSpec; chosen: string } {
  const { store, topology } = options;
  const placement = placeTicket(topology, store, project, { labels: [] }, options.reachability, {
    requires: planRequirements(store, project, profile),
    hasRoom: (n) => capacityFor(store, topology, project, kind, n) === true,
    signedOut: (n) => projectRunSignedOut(options, project, kind, profile, n) !== undefined,
  });
  const words = PROJECT_RUNS[kind];
  if (!placement.ok) {
    throw new PlanError("node_unavailable", `${words.on} ${placement.node}: ${placement.message}`, {
      node: placement.node,
    });
  }
  const { node } = placement;
  const capacity = capacityFor(store, topology, project, kind, node.name);
  if (capacity !== true) {
    throw new PlanError("at_capacity", `${words.start}: ${capacity}`, {
      project: project.slug,
      node: node.name,
    });
  }
  return { node, chosen: placement.choice.node };
}

/**
 * Routes a run without a ticket to an account (§7.11), if there is a pool;
 * throws a {@link PlanError} `accounts_exhausted` when none fits now, and
 * `node_unavailable` when its agent is signed out on `node` (§7.8).
 */
export function routeProjectRun(
  options: ProjectRunOptions,
  project: Project,
  kind: "plan" | "chat",
  profile: ResolvedProfile | undefined,
  node: string,
): AccountRouting | undefined {
  if (profile === undefined) return undefined;
  const out = projectRunSignedOut(options, project, kind, profile.name, node);
  if (out !== undefined) {
    const words = PROJECT_RUNS[kind].start;
    throw new SignedOutError("node_unavailable", `${words}: ${out.message}`, { node });
  }
  try {
    return requireAccount(options.store, project, {
      kind,
      ticket: null,
      profile,
      now: options.now(),
      marks: options.accountMarks?.(),
    });
  } catch (error) {
    if (!(error instanceof AccountsExhaustedError)) throw error;
    throw new PlanError("accounts_exhausted", `${PROJECT_RUNS[kind].start}: ${error.message}`, {
      project: project.slug,
      ...(error.until !== undefined ? { until: error.until } : {}),
    });
  }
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
  const { node, chosen } =
    handoff !== undefined
      ? { node: handoff.node, chosen: handoff.node.name }
      : placeProjectRun(options, project, "plan", PLANNER_PROFILE);
  const profileName = handoff?.from.profile ?? PLANNER_PROFILE;
  const resolved = resolveProfile(profileName, store.global, project);
  const routing =
    handoff?.routing ?? routeProjectRun(options, project, "plan", resolved, node.name);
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
  const due = <T>(step: Promise<T>) => whileDue(options, run, step);
  try {
    // A loopback engine URL fails a run on a worker (§7.6), as for implementation runs.
    const engineUrl =
      typeof options.engineUrl === "function" ? options.engineUrl(node) : options.engineUrl;
    const profile = routing?.profile ?? resolved;
    if (!profile) throw new Error(`no agent profile named ${profileName}`);
    const task = await due(
      renderTask(
        profile,
        {
          kind: "plan",
          ticket: null,
          project: { name: project.name },
          ...(handoff !== undefined ? { handoff: handoffOf(handoff.from) } : {}),
          ...promptPermissions(store, run),
        },
        options.configDir,
      ),
    );
    await due(checkSandbox(runtime, profile, node.name));
    const checkout = await preparePlanCheckout(runtime, {
      node: node.name,
      aliases: nodeAliases(topology, node, chosen),
      project,
      run: run.id,
      worktreeRoot: store.global?.worktree_root,
      request: requestFile(prompt),
    });
    run = await store.updateRun(run.id, (current) => ({ ...current, worktree: checkout.worktree }));
    await due(grantBridgeCode(store, run, credential, now()));
    run = await launch(options, run, node.name, runCommand(profile, task, checkout.worktree), {
      cwd: checkout.worktree,
      env: routedEnv(runtime, node.name, routing, runEnv(run, credential, engineUrl, node)),
    });
    const delivered = deliver(options, run, profile, task, run.terminal as string);
    return { started: true, run, delivered };
  } catch (error) {
    return endStart(options, run, error);
  }
}

/** `.board/request.md`: the person's prompt under a heading (§9.1). */
export function requestFile(prompt: string): string {
  return `# Request\n\n${prompt.trim()}\n`;
}
