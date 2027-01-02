/**
 * Rework runs (§8.3, §8.4, §8.5): after a rejected review with rounds left,
 * or a fix request from the pull request, the system moves the ticket back
 * to its `active` state (`in_progress` in the default workflow); after
 * "Request changes" in human review, the person does. The dispatcher then starts a rework run there with the profile of
 * the ticket's latest implementation run, on its node and in the same
 * worktree. Its `.board/ticket.md` and task include the review's findings,
 * the person's comment and the fix request (§7.5, §7.7).
 */
import {
  agentsGoOn,
  awaitsAcceptance,
  awaitsElevation,
  isRunInProgress,
  latestDecision,
  latestFixRequest,
  latestImplementationRun,
  latestReview,
  latestRun,
  type Project,
  type Run,
  requestableSets,
  resolveProfile,
  reworkNeeded,
  type Ticket,
} from "@herdr-board/core";
import type { Store } from "../store/store.ts";
import { effectiveSettings } from "../views/settings.ts";
import { requireAccount } from "./accounts.ts";
import { killAgent } from "./actions.ts";
import { SignOffError, signOffWait } from "./elevation.ts";
import { capacityFor, type DispatchCandidate } from "./placement.ts";
import { type ReviewPlanOptions, runNode, waitsForAccount, waitsForSignIn } from "./review.ts";
import {
  dispatchProfile,
  movedAway,
  type StartRunOptions,
  type StartRunResult,
  startRun,
} from "./start.ts";

/** A ticket whose rework run can start now, where and with which profile. */
export interface ReworkCandidate extends DispatchCandidate {
  profile: string;
  /**
   * The ticket's implementation runs whose agent still rests in the worktree
   * after submitting (§7.8): they end, as `submitted`, before the rework run
   * starts there.
   */
  replaced: Run[];
  /** The ticket's stopped or failed run, when it is that one's work that goes on. */
  continues?: Run;
}

/**
 * The project's next rework run (§8.3, §8.4): the first ticket, in key order, that
 * needs one ({@link reworkNeeded}, or a run that ended to ask for more
 * sets, §7.12) and has no other run under way, whose
 * node (its latest implementation run's, §7.3 without one) is a reachable
 * worker with room (§7.4). An implementation agent resting after its
 * submission doesn't count: the rework run replaces it.
 */
export function planRework(
  store: Store,
  project: Project,
  options: ReviewPlanOptions,
): ReworkCandidate | undefined {
  const { topology } = options;
  const settings = effectiveSettings(store, project);
  const runs = store.runs().filter((r) => r.project === project.slug);
  const reviews = store.reviews(project.slug);
  const decisions = store.decisions(project.slug);
  const fixes = store.fixRequests(project.slug);
  for (const ticket of store.tickets(project.slug)) {
    if (awaitsAcceptance(ticket)) continue;
    const latest = latestReview(reviews, ticket.key);
    const decision = latestDecision(decisions, ticket.key);
    const fix = latestFixRequest(fixes, ticket.key);
    const { maxRounds } = settings;
    const rework = reworkNeeded(ticket, project.workflow, runs, latest, maxRounds, decision, fix);
    if (!rework && continuedRun(store, project, ticket, runs) === undefined) continue;
    const own = runs.filter((r) => r.ticket === ticket.key && isRunInProgress(r));
    const replaced = own.filter((r) => r.kind === "implement" && r.submitted_at !== undefined);
    // Another run under way (one not yet submitted, or one still starting) waits.
    if (own.some((r) => r.submitted_at === undefined)) continue;
    if (replaced.some((r) => r.terminal === null)) continue;
    const implementation = latestImplementationRun(runs.filter((r) => r.ticket === ticket.key));
    const ids = new Set(replaced.map((r) => r.id));
    const profile = implementation?.profile ?? dispatchProfile(project.workflow, ticket.status);
    const node = runNode(store, project, ticket, options, "implement", profile, ids);
    if (!node) continue;
    // Its node can take it: only now the person is asked for its sets (§7.12).
    if (signOffWait(store, project, ticket) !== undefined) continue;
    if (capacityFor(store, topology, project, "implement", undefined, ids) !== true) continue;
    if (capacityFor(store, topology, project, "implement", node.name, ids) !== true) continue;
    if (waitsForAccount(store, project, ticket, "implement", profile, options)) continue;
    if (waitsForSignIn(store, project, ticket, "implement", profile, node, options)) continue;
    const ended = implementation?.state === "stopped" || implementation?.state === "failed";
    return {
      ticket,
      to: ticket.status,
      node,
      profile,
      replaced,
      ...(ended ? { continues: implementation } : {}),
    };
  }
  return undefined;
}

/**
 * The ticket's latest run, when it ended to ask for more sets (§7.12), so a
 * new run continues it as a rework run would: same profile, node and
 * worktree. It starts once the ticket's sets allow it, without another
 * sign-off when all it lacked was pre-approved. One dropped during its start
 * (§7.6) doesn't count as the latest.
 */
function continuedRun(
  store: Store,
  project: Project,
  ticket: Ticket,
  runs: readonly Run[],
): Run | undefined {
  const latest = latestRun(runs.filter((r) => r.ticket === ticket.key));
  const category = project.workflow.states.find((s) => s.id === ticket.status)?.category;
  return latest && awaitsElevation(latest, ticket, category, requestableSets(store.global))
    ? latest
    : undefined;
}

/**
 * Starts a rework run (§8.3): routes it to an account (§7.11), ends the
 * implementation agents still resting in the worktree (as `submitted`), then
 * starts a run as for a restart (§7.8): the ticket is already in its
 * `active` state and doesn't move. When no account fits any more (one was
 * marked since the plan), {@link requireAccount} throws before anything is
 * ended, so the replaced runs stay as they were; so does a set asked for
 * since that needs sign-off (a {@link SignOffError}).
 *
 * It is dropped during its start (§7.6) when its ticket is moved or set to
 * `agent: never`, or the run it continues is cancelled.
 */
export async function startReworkRun(
  options: StartRunOptions,
  project: Project,
  candidate: ReworkCandidate,
): Promise<StartRunResult> {
  const { store, runtime, now } = options;
  const current = store.ticket(project.slug, candidate.ticket.key) ?? candidate.ticket;
  const wait = signOffWait(store, project, current);
  if (wait !== undefined) throw new SignOffError(wait);
  const resolved = resolveProfile(candidate.profile, store.global, project);
  const routing =
    resolved &&
    requireAccount(store, project, {
      kind: "implement",
      ticket: candidate.ticket,
      profile: resolved,
      now: now(),
      marks: options.accountMarks?.(),
    });
  for (const run of candidate.replaced) {
    await killAgent(runtime, run);
    await store.updateRun(run.id, (latest) =>
      isRunInProgress(latest)
        ? { ...latest, state: "submitted", ended_at: latest.ended_at ?? now().toISOString() }
        : undefined,
    );
  }
  const { to, continues } = candidate;
  const calledOff = (ticket: Ticket): boolean | string => {
    if (ticket.status !== to) return true;
    const from = continues && store.run(continues.id);
    if (agentsGoOn(ticket, "active", from)) return false;
    return from?.state === "cancelled"
      ? `run ${from.id}, which it continues, was cancelled meanwhile`
      : `${ticket.key} was set to agent: never meanwhile`;
  };
  const dropped = (run: Run) => movedAway(store, run, calledOff);
  return startRun({ ...options, restart: true, dropped }, project, {
    ...candidate,
    ...(routing !== undefined ? { routing } : {}),
  });
}
