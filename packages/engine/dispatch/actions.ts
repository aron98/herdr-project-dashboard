/**
 * What the person can do about a run (§7.8, §13.3): **restart** it (a new
 * run for the same ticket, on the same node and worktree), **cancel** it, or
 * **take over** its ticket (back to the state an agent picks it up from, with
 * `agent: never`). A run still under way is ended first: its terminal is
 * killed and it is `cancelled`.
 */
import {
  isRunInProgress,
  type Project,
  type Run,
  type Ticket,
  takeOverTarget,
} from "@herdr-board/core";
import { RuntimeError } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
import { type StartRunOptions, type StartRunResult, startRun } from "./start.ts";

/** Why an action on a run was refused; the API turns it into its error. */
export class RunActionError extends Error {
  override readonly name = "RunActionError";
  constructor(
    /** `run_starting`, `not_restartable`, `cannot_take_over`, `not_cancellable`, `not_latest`, `node_unavailable`, `no_target`. */
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

type ActionOptions = Pick<StartRunOptions, "store" | "runtime" | "now">;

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
  const { error: _error, ...rest } = run;
  return { ...rest, state: "cancelled", ended_at: endedAt };
}

/** Ends a run's agent; a terminal that is already gone or finished is fine. */
async function killAgent(runtime: ActionOptions["runtime"], run: Run): Promise<void> {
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
export async function cancelRun(options: ActionOptions, run: Run): Promise<Run> {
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
  const latest = store
    .runs()
    .filter((r) => r.kind === "implement" && r.ticket === ticket.key && r.project === run.project)
    .reduce((a, b) => (Date.parse(b.started_at) >= Date.parse(a.started_at) ? b : a));
  if (latest.id !== run.id) {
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
 * new run for the ticket on the same node, in the same worktree, with the profile of the ticket's state. The ticket
 * must still be in an `active` state; it doesn't move.
 */
export async function restartRun(options: StartRunOptions, run: Run): Promise<StartRunResult> {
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
  let node: ReturnType<typeof topology.node>;
  try {
    node = topology.node(run.node);
  } catch (error) {
    throw new RunActionError(
      "not_restartable",
      error instanceof Error ? error.message : String(error),
      { run: run.id, node: run.node },
    );
  }
  // A stopped agent still rests in the worktree: it ends, so only one works there.
  if (isRunInProgress(run)) await endRun(options, run);
  else await killAgent(options.runtime, run);
  return startRun({ ...options, restart: true }, project, { ticket, to: ticket.status, node });
}

/**
 * Takes over a ticket from its latest implementation run (§7.8): ends the
 * run if it is still under way, then moves the ticket back to the state an
 * agent picks it up from (`refined` in the default workflow) with `agent:
 * never`, so no agent picks it up again. The move is the person's and
 * bypasses the workflow's transitions, which may have none back.
 */
export async function takeOver(
  options: ActionOptions,
  run: Run,
): Promise<{ run: Run; ticket: Ticket }> {
  const { store, now } = options;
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
  const ended = await endRun(options, run);
  const at = now().toISOString();
  const moved = await store.updateTicket(
    project.slug,
    ticket.key,
    (current) => ({ ...current, status: to, agent: "never", updated: at }),
    "human",
  );
  return { run: ended, ticket: moved };
}
