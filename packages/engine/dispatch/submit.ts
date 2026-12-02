/**
 * `board submit` (§7.6, §13.3): an implementation run says it is finished.
 * The engine counts the commits on the ticket's branch beyond the base, on
 * the run's node, and moves the ticket on with the actor `agent` and the
 * `has_submission` guard (§6.3), in the default workflow to `agent_review`.
 */
import {
  canTransition,
  type Project,
  type Run,
  type Ticket,
  type TransitionProblem,
  type Workflow,
} from "@herdr-board/core";
import type { NodeRuntime } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
import { transitionContext } from "../views/tickets.ts";
import { baseRef, ticketBranch } from "./checkout.ts";

/** Why a submission was refused; the API turns it into its error. */
export class SubmitError extends Error {
  override readonly name = "SubmitError";
  constructor(
    /** `not_submittable`, `already_submitted`, `no_worktree`, `node_unavailable`, `transition_rejected`. */
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/**
 * The state a submission moves a ticket to (§6.4): the first transition
 * from its state for the `agent` actor with the `has_submission` guard, else
 * the first for the `agent` actor into a `review` state.
 */
export function submitTarget(
  workflow: Pick<Workflow, "states" | "transitions">,
  status: string,
): string | undefined {
  const from = workflow.transitions.filter(
    (t) => (t.from === status || t.from === "*") && t.to !== status && t.actor.includes("agent"),
  );
  const guarded = from.find((t) => (t.guards ?? []).includes("has_submission"));
  if (guarded) return guarded.to;
  const review = new Set(workflow.states.filter((s) => s.category === "review").map((s) => s.id));
  return from.find((t) => review.has(t.to))?.to;
}

/**
 * The commits on `board/<KEY>` that aren't on the base (§6.3
 * `has_submission`), counted on the run's node in its worktree.
 */
export async function countCommits(
  runtime: NodeRuntime,
  run: Pick<Run, "node" | "worktree" | "ticket">,
  project: Pick<Project, "base_branch">,
): Promise<number> {
  if (run.worktree === null || run.ticket === null) {
    throw new SubmitError("no_worktree", "the run has no worktree yet");
  }
  const range = `${baseRef(project)}..refs/heads/${ticketBranch(run.ticket)}`;
  let result: Awaited<ReturnType<NodeRuntime["exec"]>>;
  try {
    result = await runtime.exec(run.node, [
      "git",
      "-C",
      run.worktree,
      "rev-list",
      "--count",
      range,
    ]);
  } catch (error) {
    throw new SubmitError(
      "node_unavailable",
      `couldn't count the commits on ${run.node}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const count = Number(result.stdout.trim());
  if (result.code !== 0 || !Number.isInteger(count) || count < 0) {
    const why = result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`;
    throw new SubmitError("node_unavailable", `couldn't count the commits on ${run.node}: ${why}`);
  }
  return count;
}

export interface SubmitResult {
  run: Run;
  ticket: Ticket;
  commits: number;
}

/**
 * Submits an implementation run's work (§7.6): checks the run may submit
 * for `key`, counts its commits, moves the ticket as the agent, and records
 * the summary and `submitted_at` on the run. The run stays unfinished until
 * its agent goes idle (§7.8), so its token still works for discovered
 * tickets. Throws a {@link SubmitError}.
 */
export async function submitRun(
  store: Store,
  runtime: NodeRuntime,
  run: Run,
  key: string,
  summary: string,
  now: Date,
): Promise<SubmitResult> {
  if (run.kind !== "implement" || run.ticket !== key) {
    throw new SubmitError("not_submittable", `run ${run.id} can't submit ${key}`, {
      run: run.id,
      ticket: key,
    });
  }
  if (run.submitted_at !== undefined) {
    throw new SubmitError("already_submitted", `run ${run.id} has already submitted`, {
      run: run.id,
      submitted_at: run.submitted_at,
    });
  }
  const project = store.project(run.project);
  if (!project) throw new SubmitError("not_submittable", `unknown project ${run.project}`);
  const commits = await countCommits(runtime, run, project);
  const ticket = await store.updateTicket(
    project.slug,
    key,
    (current) => {
      const p = store.project(project.slug) ?? project;
      const to = submitTarget(p.workflow, current.status);
      const reject = (reasons: TransitionProblem[], target: string | undefined) =>
        new SubmitError(
          "transition_rejected",
          `${current.key} can't move from ${current.status}${target ? ` to ${target}` : ""}: ${reasons
            .map((r) => r.message)
            .join("; ")}`,
          { ticket: current.key, from: current.status, to: target ?? null, reasons },
        );
      if (to === undefined) {
        throw reject(
          [
            {
              code: "no_transition",
              message: `no transition from ${current.status} for a submitting agent`,
            },
          ],
          undefined,
        );
      }
      const check = canTransition(
        current,
        to,
        { type: "agent", ticket: run.ticket as string },
        {
          ...transitionContext(store, p, current, true, now),
          submission: { commits },
        },
      );
      if (!check.allowed) throw reject(check.reasons, to);
      return { ...current, status: to, updated: now.toISOString() };
    },
    `agent:${run.id}`,
  );
  const updated = await store.updateRun(run.id, (current) => ({
    ...current,
    summary,
    submitted_at: now.toISOString(),
  }));
  return { run: updated, ticket, commits };
}
