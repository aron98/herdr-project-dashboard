/**
 * What the person can do about a run (§7.8, §13.3): **restart** it (a new
 * run for the same ticket, on the same node and worktree, or a new planning
 * run with the same request), **cancel** it, or
 * **take over** its ticket (back to the state an agent picks it up from, with
 * `agent: never`). A run still under way is ended first: its terminal is
 * killed and it is `cancelled`.
 *
 * Actions on one ticket's runs take turns: each looks at the run as the one
 * before left it, so two restarts at once (a double click) can't both start
 * an agent in the ticket's worktree.
 */
import {
  ACCEPTANCE_WAIT,
  awaitsAcceptance,
  isRunInProgress,
  latestImplementationRun,
  type Project,
  permissionWait,
  type Run,
  type RunElevation,
  resolveProfile,
  restartElevation,
  reviewProfile,
  type Ticket,
  takeOverTarget,
  unknownRequestedSets,
} from "@herdr-board/core";
import { type NodesResponse, RUN_LABEL } from "../nodes/service.ts";
import type { NodeSpec } from "../nodes/topology.ts";
import { RuntimeError } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
import { accountWait, linkHandoff } from "./accounts.ts";
import { refusalOf } from "./elevation.ts";
import { capacityFor } from "./placement.ts";
import { PlanError, SignedOutError, startPlanRun } from "./plan.ts";
import { restingReviewers, startReviewRun } from "./review.ts";
import { signedOutFor } from "./sign-in.ts";
import { restartRefusal } from "./standing.ts";
import { dispatchProfile, type StartRunOptions, type StartRunResult, startRun } from "./start.ts";

/** Why an action on a run was refused; the API turns it into its error. */
export class RunActionError extends Error {
  override readonly name = "RunActionError";
  constructor(
    /** `run_starting`, `not_restartable`, `at_capacity`, `accounts_exhausted`, `cannot_take_over`, `not_cancellable`, `not_latest`, `node_unavailable`, `no_target`, `needs_sign_off`, `unknown_permission_set`, `needs_sandbox`, `needs_ssh_remote`, `chat_run`, `agent_signed_out`. */
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** A restart also needs the latest node check, for its agent's login (§7.8). */
export type RestartOptions = StartRunOptions & { reachability?: NodesResponse | undefined };

type ActionOptions = Pick<StartRunOptions, "store" | "runtime" | "now">;

/**
 * Refuses an action on a chat run (§9.3): the person ends a chat, and reopens
 * it, from the chat.
 */
function notOfChat(run: Run): void {
  if (run.chat === undefined) return;
  throw new RunActionError(
    "chat_run",
    `run ${run.id} is the chat ${run.chat}'s: end or reopen the chat instead`,
    { run: run.id, chat: run.chat },
  );
}

/** The action under way, or last queued, on each ticket's runs, per store. */
const turns = new WeakMap<Store, Map<string, Promise<unknown>>>();

/**
 * Runs `action` once the actions queued before it on the run's ticket are
 * done, with the run as it is in the store then.
 */
export function inTurn<T>(store: Store, run: Run, action: (run: Run) => Promise<T>): Promise<T> {
  let queue = turns.get(store);
  if (!queue) {
    queue = new Map();
    turns.set(store, queue);
  }
  const key = `${run.project}/${run.ticket ?? run.id}`;
  const result = (queue.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(() => action(store.run(run.id) ?? run));
  const done = result.catch(() => {});
  queue.set(key, done);
  void done.then(() => {
    if (queue.get(key) === done) queue.delete(key);
  });
  return result;
}

/**
 * Ends a run that is still under way (§7.8): kills its terminal, if it still
 * runs, and records it as `cancelled`. A run whose start is under way (no
 * terminal yet) can't be ended. Returns the run as it is afterwards.
 */
export async function endRun(options: ActionOptions, run: Run): Promise<Run> {
  const { store, runtime, now } = options;
  if (!isRunInProgress(run)) return run;
  if (run.terminal === null) {
    throw new RunActionError("run_starting", `run ${run.id} is starting; try again in a moment`, {
      run: run.id,
    });
  }
  await killAgent(runtime, run);
  return store.updateRun(run.id, (current) =>
    // The tracker may have seen the kill first and failed the run: the person
    // cancelled it, so the failure it recorded doesn't stand.
    current.state === "cancelled" || current.state === "submitted"
      ? undefined
      : cancelled(current, current.ended_at ?? now().toISOString()),
  );
}

/** A run the person cancelled: `cancelled`, without a failure's `error`. */
function cancelled(run: Run, endedAt: string): Run {
  const { error: _error, rested: _rested, ...rest } = run;
  return { ...rest, state: "cancelled", ended_at: endedAt };
}

/** Ends a run's agent; a terminal that is already gone or finished is fine. */
export async function killAgent(runtime: ActionOptions["runtime"], run: Run): Promise<void> {
  if (run.terminal === null) return;
  try {
    await runtime.kill(run.terminal);
  } catch (error) {
    const gone = error instanceof RuntimeError && ["not_found", "finished"].includes(error.kind);
    if (!gone) {
      throw new RunActionError(
        "node_unavailable",
        `couldn't end the agent of run ${run.id} on ${run.node}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { run: run.id, node: run.node },
      );
    }
  }
}

/**
 * Cancels a run (§7.8): one under way is ended ({@link endRun}); a stopped or
 * failed one becomes `cancelled`, which resolves its `agent_stopped` item.
 * The ticket stays where it is.
 */
export function cancelRun(options: ActionOptions, run: Run): Promise<Run> {
  return inTurn(options.store, run, (current) => cancelNow(options, current));
}

async function cancelNow(options: ActionOptions, run: Run): Promise<Run> {
  notOfChat(run);
  if (run.state === "submitted" || run.state === "cancelled") {
    throw new RunActionError("not_cancellable", `run ${run.id} is ${run.state}`, {
      run: run.id,
      state: run.state,
    });
  }
  if (isRunInProgress(run)) return endRun(options, run);
  return options.store.updateRun(run.id, (current) =>
    current.state === "stopped" || current.state === "failed"
      ? cancelled(current, current.ended_at ?? options.now().toISOString())
      : undefined,
  );
}

/** The project and ticket of an implementation run that is its ticket's latest. */
function latestOfTicket(
  store: Store,
  run: Run,
  refused: "not_restartable" | "cannot_take_over",
): { project: Project; ticket: Ticket } {
  const project = store.project(run.project);
  const ticket = run.ticket === null ? undefined : store.ticket(run.project, run.ticket);
  if (run.kind !== "implement" || !project || !ticket) {
    throw new RunActionError(refused, `run ${run.id} isn't an implementation run of a ticket`, {
      run: run.id,
      kind: run.kind,
    });
  }
  // The same rule as the views and `board run <KEY>`, so the run they offer
  // the action on is the one accepted here.
  const latest = latestImplementationRun(
    store.runs().filter((r) => r.ticket === ticket.key && r.project === run.project),
  );
  if (latest !== undefined && latest.id !== run.id) {
    throw new RunActionError(
      "not_latest",
      `run ${run.id} isn't ${ticket.key}'s latest implementation run`,
      {
        run: run.id,
        latest: latest.id,
      },
    );
  }
  return { project, ticket };
}

/**
 * Restarts a ticket's latest implementation run (§7.8): ends it if it is
 * still under way (or its stopped agent, which still rests), then starts a
 * new run for the ticket on the same node, in the same worktree, with the
 * profile of the ticket's state. The ticket must still be in an `active`
 * state, and doesn't move; the limits (§7.4) must leave room for the new run.
 *
 * A restart that can't go through is refused before anything is ended. What
 * it depends on may still change while the agent is being killed (a set added
 * to the ticket, §7.12), so it is checked again then; refused only now, the
 * run is left `stopped`, for the person to restart, not `cancelled`. So is
 * it when the new run is dropped during its start because the ticket moved
 * (§7.6): moved back, the ticket's run can be restarted again.
 *
 * A review or planning run that ended without submitting is restarted too
 * ({@link restartReview}, {@link restartPlan}).
 */
export function restartRun(options: RestartOptions, run: Run): Promise<StartRunResult> {
  return inTurn(options.store, run, (current) => restartNow(options, current));
}

async function restartNow(options: RestartOptions, run: Run): Promise<StartRunResult> {
  notOfChat(run);
  if (run.kind === "review") return restartReview(options, run);
  if (run.kind === "plan") return restartPlan(options, run);
  let checked = checkRestart(options, run);
  // A stopped agent still rests in the worktree: the new run ends it before
  // it starts there (startRun), so only one works there.
  if (isRunInProgress(run)) {
    const ended = await endRun(options, run);
    try {
      checked = checkRestart(options, ended);
    } catch (error) {
      throw await refusedLate(options, ended, error);
    }
  }
  // Nothing is awaited between the check and the start's own (takeElevation).
  const { project, ticket, node, elevation } = checked;
  const result = await startRun({ ...options, restart: true }, project, {
    ticket,
    to: ticket.status,
    node,
    ...(elevation !== undefined ? { elevation } : {}),
  });
  if (result.run.dropped && isRunInProgress(run)) await leaveStopped(options.store, run);
  return result;
}

/** Throws why a review or planning run can't be restarted ({@link restartRefusal}), if it can't. */
function requireStanding(store: Store, run: Run): void {
  const refused = restartRefusal(store, run);
  if (refused === undefined) return;
  throw new RunActionError(refused.code, refused.message, {
    run: run.id,
    kind: run.kind,
    state: run.state,
    ...(run.ticket !== null ? { ticket: run.ticket } : {}),
  });
}

/**
 * Restarts a review run that ended without submitting (§7.8): a new review
 * run of the same submitted commit, and so of the same round, on the same
 * node, with the profile of the ticket's state, within the limits. The
 * ticket doesn't move. An agent that still rests in the review's folder is
 * ended by the start.
 */
async function restartReview(options: RestartOptions, run: Run): Promise<StartRunResult> {
  const { store, topology } = options;
  requireStanding(store, run);
  const project = store.project(run.project) as Project;
  const ticket = store.ticket(project.slug, run.ticket as string) as Ticket;
  refuseUnaccepted(run, ticket);
  const profile = reviewProfile(project.workflow, ticket.status) as string;
  const node = nodeOf(topology, run);
  const replaced = restingReviewers(
    store.runs().filter((r) => r.project === project.slug),
    ticket.key,
  );
  requireRoom(
    run,
    ticket.key,
    capacityFor(store, topology, project, "review", node.name, replaced),
  );
  requireAccountFor(options, project, ticket, run, "review", profile);
  requireSignedIn(options, project, ticket, run, "review", profile);
  return startReviewRun(options, project, {
    ticket,
    profile,
    node,
    ...(run.head !== undefined ? { commit: run.head.slice(run.head.lastIndexOf("@") + 1) } : {}),
  });
}

/**
 * Restarts a planning run that ended without a draft (§7.8): a new planning
 * run with its request, placed and limited as any planning run (§9.1), since
 * each works in a folder of its own. The old one's agent, if it still
 * rests, is ended once the new run is recorded.
 */
async function restartPlan(options: RestartOptions, run: Run): Promise<StartRunResult> {
  const { store } = options;
  requireStanding(store, run);
  const project = store.project(run.project) as Project;
  let result: StartRunResult;
  try {
    result = await startPlanRun(
      // What a run saw is the person's to answer with this restart (§7.8).
      { ...options, reachability: options.reachability, bySeen: false },
      project,
      run.prompt as string,
    );
  } catch (error) {
    if (!(error instanceof PlanError)) throw error;
    const code = error instanceof SignedOutError ? "agent_signed_out" : error.code;
    throw new RunActionError(code, error.message, { ...error.details, run: run.id });
  }
  // Its hand-off (§7.11), if one waits, is this restart: no second run plans the request.
  if (run.limit !== undefined) await linkHandoff(store, run, result.run);
  try {
    // By its label: herdr-core may have given the recorded address to another terminal.
    const terminals = await options.runtime.list(run.node, { [RUN_LABEL]: run.id });
    for (const terminal of terminals) {
      if (terminal.labels[RUN_LABEL] !== run.id || terminal.state !== "live") continue;
      await killAgent(options.runtime, { ...run, terminal: terminal.address });
    }
  } catch (error) {
    // It rests in a folder of its own, and its token is refused: only its terminal is left.
    console.error(`couldn't end the agent of run ${run.id}:`, error);
  }
  return result;
}

/** Refuses to start a run for a ticket that waits for the person's acceptance (§14.7). */
function refuseUnaccepted(run: Run, ticket: Ticket): void {
  if (!awaitsAcceptance(ticket)) return;
  throw new RunActionError(
    "not_restartable",
    `${ticket.key} can't start again: ${ACCEPTANCE_WAIT}`,
    { run: run.id, ticket: ticket.key },
  );
}

/** The node a run was on, where its restart goes; refused when the config no longer has it. */
function nodeOf(topology: StartRunOptions["topology"], run: Run): NodeSpec {
  try {
    return topology.node(run.node);
  } catch (error) {
    throw new RunActionError(
      "not_restartable",
      error instanceof Error ? error.message : String(error),
      { run: run.id, node: run.node },
    );
  }
}

/** Refuses a restart for which the limits (§7.4) leave no room. */
function requireRoom(run: Run, key: string, room: true | string): void {
  if (room === true) return;
  throw new RunActionError("at_capacity", `${key} can't start again now: ${room}`, {
    run: run.id,
    node: run.node,
  });
}

/** Refuses a restart no account of the pool fits now (§7.11), before anything is ended. */
function requireAccountFor(
  options: StartRunOptions,
  project: Project,
  ticket: Ticket,
  run: Run,
  kind: "implement" | "review",
  profile: string,
): void {
  const { store } = options;
  const waits = accountWait(store, project, {
    kind,
    ticket,
    profile: resolveProfile(profile, store.global, project),
    now: options.now(),
    marks: options.accountMarks?.(),
  });
  if (waits === undefined) return;
  throw new RunActionError(
    "accounts_exhausted",
    `${ticket.key} can't start again now: ${waits.message}`,
    { run: run.id, ...(waits.waiting ? { until: waits.until } : {}) },
  );
}

/**
 * Refuses a restart whose agent's login has expired on its node (§7.8). What
 * a run saw doesn't refuse it: that is the person's to answer with it.
 */
function requireSignedIn(
  options: RestartOptions,
  project: Project,
  ticket: Ticket,
  run: Run,
  kind: "implement" | "review",
  profile: string,
): void {
  const { store, topology, reachability } = options;
  const node = nodeOf(topology, run).name;
  const out = signedOutFor(
    { store, topology, reachability },
    project,
    { kind, ticket, profile, node, now: options.now(), marks: options.accountMarks?.() },
    { bySeen: false },
  );
  if (out === undefined) return;
  throw new RunActionError("agent_signed_out", `${ticket.key} can't start again: ${out.message}`, {
    run: run.id,
    node,
  });
}

/**
 * A restart refused once its run's agent was ended: the run becomes
 * `stopped`, so its `agent_stopped` item offers Restart again, unless its
 * ticket has left the state it could be restarted in. Returns the error to throw.
 */
async function refusedLate(options: ActionOptions, run: Run, error: unknown): Promise<unknown> {
  if (!(error instanceof RunActionError) || error.code === "not_restartable") return error;
  await leaveStopped(options.store, run);
  return new RunActionError(
    error.code,
    `${error.message} (this changed while its agent was being ended: run ${run.id} has stopped)`,
    { ...error.details, ended: true },
  );
}

/** Gives a run that a restart ended for nothing back to the person, as `stopped`. */
async function leaveStopped(store: Store, run: Run): Promise<void> {
  await store.updateRun(run.id, (current) =>
    current.state === "cancelled" ? { ...current, state: "stopped" } : undefined,
  );
}

/** What a restart starts with. */
interface CheckedRestart {
  project: Project;
  ticket: Ticket;
  node: NodeSpec;
  elevation: RunElevation | undefined;
}

/** Whether a run can be restarted now, as the ticket, the config and the limits are; throws why not. */
function checkRestart(options: RestartOptions, run: Run): CheckedRestart {
  const { store, topology } = options;
  const { project, ticket } = latestOfTicket(store, run, "not_restartable");
  const category = project.workflow.states.find((s) => s.id === ticket.status)?.category;
  if (category !== "active") {
    throw new RunActionError(
      "not_restartable",
      `${ticket.key} is in ${ticket.status}, not in an active state`,
      { run: run.id, ticket: ticket.key, status: ticket.status },
    );
  }
  refuseUnaccepted(run, ticket);
  const node = nodeOf(topology, run);
  const elevation = signedOff(options, project, ticket, run);
  // The limits (§7.4) hold for the new run as for any other; the run it
  // replaces is about to end, so it doesn't count.
  requireRoom(
    run,
    ticket.key,
    capacityFor(store, topology, project, "implement", node.name, run.id),
  );
  // A restart is routed too (§7.11): while no account fits, nothing is ended.
  requireAccountFor(
    options,
    project,
    ticket,
    run,
    "implement",
    dispatchProfile(project.workflow, ticket.status),
  );
  requireSignedIn(
    options,
    project,
    ticket,
    run,
    "implement",
    dispatchProfile(project.workflow, ticket.status),
  );
  return { project, ticket, node, elevation };
}

/**
 * What the person's restart elevates the new run to (§7.12): the run's own
 * elevated sets and any approved since, for which the restart is the
 * sign-off. Refused when the ticket asks for a set the config doesn't define
 * (nobody can approve it), for another set that needs sign-off (approved or
 * refused first, never dropped silently), or when the sets can't be granted
 * any more.
 */
function signedOff(
  options: StartRunOptions,
  project: Project,
  ticket: Ticket,
  run: Run,
): RunElevation | undefined {
  const { store } = options;
  const unknown = unknownRequestedSets(ticket, store.global);
  if (unknown.length > 0) {
    const them = unknown.length === 1 ? "it" : "them";
    throw new RunActionError(
      "unknown_permission_set",
      `${ticket.key} can't start again now: the config defines no permission set ${unknown.join(", ")}; remove ${them} from the ticket, or define ${them} in the config`,
      { run: run.id, ticket: ticket.key, sets: unknown },
    );
  }
  const grant = store.grants.get(project.slug, ticket.key);
  const elevation = restartElevation(run, grant, ticket, store.global, project, options.now());
  const wait = permissionWait(ticket, store.global, project, elevation?.sets);
  if (wait !== undefined) {
    throw new RunActionError(
      "needs_sign_off",
      `${ticket.key} can't start again now: ${wait}; approve or refuse it first`,
      { run: run.id, ticket: ticket.key },
    );
  }
  const refusal =
    elevation &&
    refusalOf(store, project, elevation.sets, dispatchProfile(project.workflow, ticket.status));
  if (refusal !== undefined) {
    throw new RunActionError(refusal.code, `${ticket.key} can't start again: ${refusal.message}`, {
      run: run.id,
      ticket: ticket.key,
      sets: refusal.sets,
    });
  }
  return elevation;
}

/**
 * Takes over a ticket from its latest implementation run (§7.8): ends the
 * run if it is still under way, then moves the ticket back to the state an
 * agent picks it up from (`refined` in the default workflow) with `agent:
 * never`, so no agent picks it up again. The move is the person's and
 * bypasses the workflow's transitions, which may have none back.
 */
export function takeOver(options: ActionOptions, run: Run): Promise<{ run: Run; ticket: Ticket }> {
  return inTurn(options.store, run, (current) => takeOverNow(options, current));
}

async function takeOverNow(
  options: ActionOptions,
  run: Run,
): Promise<{ run: Run; ticket: Ticket }> {
  const { store, now } = options;
  notOfChat(run);
  const { project, ticket } = latestOfTicket(store, run, "cannot_take_over");
  const category = project.workflow.states.find((s) => s.id === ticket.status)?.category;
  if (category !== "active") {
    throw new RunActionError(
      "cannot_take_over",
      `${ticket.key} is in ${ticket.status}, not in an active state`,
      { run: run.id, ticket: ticket.key, status: ticket.status },
    );
  }
  const to = takeOverTarget(project.workflow, ticket.status);
  if (to === undefined || to === ticket.status) {
    throw new RunActionError(
      "no_target",
      `the workflow has no state to take ${ticket.key} back to`,
      {
        ticket: ticket.key,
        status: ticket.status,
      },
    );
  }
  await endRun(options, run);
  // The person has the ticket now: its agent can't go on with the run (§7.8).
  const ended = await store.updateRun(run.id, ({ rested, ...current }) =>
    rested ? current : undefined,
  );
  const at = now().toISOString();
  const moved = await store.updateTicket(
    project.slug,
    ticket.key,
    (current) => ({ ...current, status: to, agent: "never", updated: at }),
    "human",
  );
  return { run: ended, ticket: moved };
}
