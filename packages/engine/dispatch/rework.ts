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
  isRunInProgress,
  latestDecision,
  latestFixRequest,
  latestReview,
  type Project,
  type Run,
  resolveProfile,
  reworkNeeded,
} from "@herdr-board/core";
import type { Store } from "../store/store.ts";
import { effectiveSettings } from "../views/settings.ts";
import { requireAccount } from "./accounts.ts";
import { killAgent } from "./actions.ts";
import { capacityFor, type DispatchCandidate } from "./placement.ts";
import { type ReviewPlanOptions, runNode, waitsForAccount } from "./review.ts";
import { dispatchProfile, type StartRunOptions, type StartRunResult, startRun } from "./start.ts";

/** A ticket whose rework run can start now, where and with which profile. */
export interface ReworkCandidate extends DispatchCandidate {
  profile: string;
  /**
   * The ticket's implementation runs whose agent still rests in the worktree
   * after submitting (§7.8): they end, as `submitted`, before the rework run
   * starts there.
   */
  replaced: Run[];
}

/**
 * The project's next rework run (§8.3, §8.4): the first ticket, in key order, that
 * needs one ({@link reworkNeeded}) and has no other run under way, whose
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
    const latest = latestReview(reviews, ticket.key);
    const decision = latestDecision(decisions, ticket.key);
    const fix = latestFixRequest(fixes, ticket.key);
    if (!reworkNeeded(ticket, project.workflow, runs, latest, settings.maxRounds, decision, fix)) {
      continue;
    }
    // TODO(M16.3): wait while permissionWait(ticket, …) holds, as a new run
    // does: a rework run never drops a set that needs sign-off (§7.12).
    const own = runs.filter((r) => r.ticket === ticket.key && isRunInProgress(r));
    const replaced = own.filter((r) => r.kind === "implement" && r.submitted_at !== undefined);
    // Another run under way (one not yet submitted, or one still starting) waits.
    if (own.some((r) => r.submitted_at === undefined)) continue;
    if (replaced.some((r) => r.terminal === null)) continue;
    const implementation = runs
      .filter((r) => r.kind === "implement" && r.ticket === ticket.key)
      .reduce<Run | undefined>(
        (best, r) => (best === undefined || r.started_at >= best.started_at ? r : best),
        undefined,
      );
    const ids = new Set(replaced.map((r) => r.id));
    const node = runNode(store, project, ticket, options, "implement", ids);
    if (!node) continue;
    if (capacityFor(store, topology, project, "implement", undefined, ids) !== true) continue;
    if (capacityFor(store, topology, project, "implement", node.name, ids) !== true) continue;
    const profile = implementation?.profile ?? dispatchProfile(project.workflow, ticket.status);
    if (waitsForAccount(store, project, ticket, "implement", profile, options)) continue;
    return {
      ticket,
      to: ticket.status,
      node,
      profile,
      replaced,
    };
  }
  return undefined;
}

/**
 * Starts a rework run (§8.3): routes it to an account (§7.11), ends the
 * implementation agents still resting in the worktree (as `submitted`), then
 * starts a run as for a restart (§7.8): the ticket is already in its
 * `active` state and doesn't move. When no account fits any more (one was
 * marked since the plan), {@link requireAccount} throws before anything is
 * ended, so the replaced runs stay as they were.
 */
export async function startReworkRun(
  options: StartRunOptions,
  project: Project,
  candidate: ReworkCandidate,
): Promise<StartRunResult> {
  const { store, runtime, now } = options;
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
  return startRun({ ...options, restart: true }, project, {
    ...candidate,
    ...(routing !== undefined ? { routing } : {}),
  });
}
