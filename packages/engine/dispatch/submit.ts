/**
 * `board submit` (§7.6, §13.3): an implementation run says it is finished.
 * The engine reads the head of the ticket's branch, the commit the review
 * reads (§8.2.1), and counts the commits up to it beyond the base, on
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
import { execGuarded } from "./git.ts";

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

/** What an implementation run submits (§7.6): the branch's head, and its commits beyond the base. */
export interface Submission {
  /** The commit `board/<KEY>` points to at the submission: the one the review reads (§8.2.1). */
  head: string;
  /** The commits on the branch up to `head` that aren't on the base (§6.3 `has_submission`). */
  commits: number;
}

/**
 * Reads a submission on the run's node, in its worktree: the head of
 * `board/<KEY>` now, and the commits up to it beyond the base. The agent
 * may go on committing after it submits (§7.8); the review is of this head.
 */
export async function readSubmission(
  runtime: NodeRuntime,
  run: Pick<Run, "node" | "worktree" | "ticket" | "clone">,
  project: Pick<Project, "base_branch">,
): Promise<Submission> {
  if (run.worktree === null || run.ticket === null) {
    throw new SubmitError("no_worktree", "the run has no worktree yet");
  }
  const worktree = run.worktree;
  const git = async (what: string, args: string[]): Promise<string> => {
    let result: Awaited<ReturnType<NodeRuntime["exec"]>>;
    try {
      result = await execGuarded(runtime, run.node, ["git", "-C", worktree, ...args], {
        clone: run.clone,
      });
    } catch (error) {
      throw new SubmitError(
        "node_unavailable",
        `couldn't ${what} on ${run.node}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (result.code !== 0) {
      const why = result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`;
      throw new SubmitError("node_unavailable", `couldn't ${what} on ${run.node}: ${why}`);
    }
    return result.stdout.trim();
  };
  const head = await git("read the branch's head", [
    "rev-parse",
    `refs/heads/${ticketBranch(run.ticket)}^{commit}`,
  ]);
  if (!/^[0-9a-f]{4,64}$/.test(head)) {
    throw new SubmitError(
      "node_unavailable",
      `couldn't read the branch's head on ${run.node}: ${head || "no commit"}`,
    );
  }
  const counted = await git("count the commits", [
    "rev-list",
    "--count",
    `${baseRef(project)}..${head}`,
  ]);
  const commits = Number(counted);
  if (counted === "" || !Number.isInteger(commits) || commits < 0) {
    throw new SubmitError(
      "node_unavailable",
      `couldn't count the commits on ${run.node}: ${counted || "no answer"}`,
    );
  }
  return { head, commits };
}

export interface SubmitResult {
  run: Run;
  ticket: Ticket;
  commits: number;
  /** The submitted commit. */
  head: string;
}

/**
 * Submits an implementation run's work (§7.6): checks the run may submit
 * for `key`, reads the branch's head and counts its commits, moves the
 * ticket as the agent, and records the summary, the submitted commit
 * (`head`) and `submitted_at` on the run. The run stays unfinished until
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
  const { head, commits } = await readSubmission(runtime, run, project);
  // The submitted commit is on the run before the ticket moves: the move
  // starts the review (§8.2), which reads it. A refused move takes it off.
  const submitted = `${ticketBranch(key)}@${head}`;
  await store.updateRun(run.id, (current) => ({ ...current, head: submitted }));
  const restoreHead = () =>
    store.updateRun(run.id, (current) => {
      const { head: _head, ...rest } = current;
      return rest;
    });
  let ticket: Ticket;
  try {
    ticket = await store.updateTicket(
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
  } catch (error) {
    await restoreHead();
    throw error;
  }
  const updated = await store.updateRun(run.id, (current) => ({
    ...current,
    summary,
    head: submitted,
    submitted_at: now.toISOString(),
  }));
  return { run: updated, ticket, commits, head };
}
