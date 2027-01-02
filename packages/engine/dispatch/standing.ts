/**
 * Whether an ended run still stands for its ticket, or a planning run for its
 * project (§7.8): nothing has come after it, so the person can restart it,
 * and, when only the stop grace ended it, its agent can go on with it. No
 * I/O here: the run actions, the tracker and the views ask the same rules.
 */
import {
  awaitsAcceptance,
  isRunResting,
  latestRun,
  type Project,
  type Run,
  reviewProfile,
  type Ticket,
} from "@herdr-board/core";
import type { Store } from "../store/store.ts";

/**
 * When the ticket entered its review state, for "one review run each time
 * it enters the state" (§8.2): the engine's record (§11). Without one (a
 * ticket written into the state by hand, an older data folder) it is the
 * latest submission, else the start of time: never the ticket's `updated`,
 * which every edit moves, so editing a ticket can't start another run.
 */
export function reviewSince(store: Store, project: Project, ticket: Ticket): string {
  const entered = store.enteredAt(project.slug, ticket.key);
  if (entered !== undefined) return entered;
  const submitted = store
    .runs()
    .filter((r) => r.kind === "implement" && r.project === project.slug && r.ticket === ticket.key)
    .map((r) => r.submitted_at)
    .filter((at): at is string => at !== undefined)
    .reduce<string | undefined>(
      (latest, at) => (latest === undefined || Date.parse(at) > Date.parse(latest) ? at : latest),
      undefined,
    );
  return submitted ?? new Date(0).toISOString();
}

/**
 * Whether the ticket has left the review `run` was started for (§8.2): it is
 * in a state without a `review` effect, or came back to one since, which
 * gets a run of its own.
 */
export function leftReview(store: Store, project: Project, ticket: Ticket, run: Run): boolean {
  const current = store.project(project.slug) ?? project;
  return (
    reviewProfile(current.workflow, ticket.status) === undefined ||
    Date.parse(run.started_at) < Date.parse(reviewSince(store, current, ticket))
  );
}

/**
 * The latest run of what `run` is about: of its ticket, whatever the kind,
 * or for a planning run of the project's planning runs. A run dropped during
 * its start doesn't hide the one before it.
 */
export function latestBeside(store: Store, run: Run): Run | undefined {
  return latestRun(
    store
      .runs()
      .filter(
        (r) =>
          r.project === run.project &&
          (run.ticket === null
            ? r.ticket === null && r.kind === run.kind
            : r.ticket === run.ticket),
      ),
  );
}

/** States from which a review or planning run that hasn't submitted is restarted. */
const ENDED: readonly Run["state"][] = ["stopped", "failed", "cancelled"];

/** Why a run can't be restarted, with the code of its refusal (§13.3). */
export interface Standing {
  code: "not_restartable" | "not_latest";
  message: string;
}

/**
 * Why the person can't restart a review or planning run now (§7.8), apart
 * from the limits, its node and the accounts; `undefined` when they can. It
 * must have ended without submitting and be the latest run of its ticket,
 * which must still be in the review it was started for, or the project's
 * latest planning run.
 */
export function restartRefusal(store: Store, run: Run): Standing | undefined {
  const refuse = (message: string): Standing => ({ code: "not_restartable", message });
  const project = store.project(run.project);
  if (!project) return refuse(`the project of run ${run.id} can't be found`);
  if (run.kind !== "review" && run.kind !== "plan") {
    return refuse(`run ${run.id} isn't a review or planning run`);
  }
  // A run cancelled after it submitted keeps `submitted_at`.
  if (run.state === "submitted" || run.submitted_at !== undefined) {
    return refuse(`run ${run.id} has submitted`);
  }
  if (!ENDED.includes(run.state)) {
    return refuse(`run ${run.id} is still under way; cancel it first`);
  }
  const latest = latestBeside(store, run);
  if (latest !== undefined && latest.id !== run.id) {
    return {
      code: "not_latest",
      message: `run ${run.id} isn't ${run.ticket === null ? `${project.slug}'s latest planning run` : `${run.ticket}'s latest run`}`,
    };
  }
  if (run.kind === "plan") {
    return run.prompt === undefined ? refuse(`run ${run.id} has no request`) : undefined;
  }
  const ticket = run.ticket === null ? undefined : store.ticket(project.slug, run.ticket);
  if (!ticket) return refuse(`${run.ticket} can't be found`);
  if (leftReview(store, project, ticket, run)) {
    return refuse(`${ticket.key} has left the review run ${run.id} was started for`);
  }
  return undefined;
}

/** Whether the views offer Restart on a review or planning run (§3.1, §7.8). */
export function restartable(store: Store, run: Run): boolean {
  if (run.kind !== "review" && run.kind !== "plan") return false;
  if (store.pauseOf(run.project) !== undefined) return false;
  if (restartRefusal(store, run) !== undefined) return false;
  const ticket = run.ticket === null ? undefined : store.ticket(run.project, run.ticket);
  return ticket === undefined || !awaitsAcceptance(ticket);
}

/**
 * Whether a stopped run goes on when its agent works again (§7.8): only the
 * stop grace ended it (`rested`), no later run of its ticket (for a planning
 * run, of the project's planning runs) has started, and its ticket hasn't
 * moved since and doesn't wait for the person's acceptance (§14.7), and no
 * pause of its project ends its agent (§7.1). Whether its terminal still runs
 * is for the caller to check.
 */
export function canGoOn(store: Store, run: Run): boolean {
  if (!isRunResting(run) || run.ended_at === null) return false;
  const project = store.project(run.project);
  if (!project || latestBeside(store, run)?.id !== run.id) return false;
  const endBefore = store.pauses.endBefore(run.project);
  if (endBefore !== undefined && Date.parse(run.started_at) <= endBefore) return false;
  if (run.ticket === null) return run.kind === "plan";
  const ticket = store.ticket(project.slug, run.ticket);
  if (!ticket || awaitsAcceptance(ticket)) return false;
  const entered = store.enteredAt(project.slug, ticket.key);
  if (entered !== undefined && Date.parse(entered) >= Date.parse(run.ended_at)) return false;
  if (run.kind === "review") return !leftReview(store, project, ticket, run);
  return project.workflow.states.find((s) => s.id === ticket.status)?.category === "active";
}
