/**
 * Review runs (§8.1, §8.2): on entering a state with a `review` effect
 * (`agent_review` in the default workflow), the engine starts a review run in
 * a separate worktree at the submitted commit. The reviewer sees the ticket
 * and the diff only, and its token can do nothing but read its ticket and
 * project and submit one review (§13.2), which the engine checks, completes
 * and stores as `reviews/<KEY>/round-<n>.json` (§5.4).
 */
import {
  ACCEPTANCE_WAIT,
  type AccountMark,
  awaitsAcceptance,
  checkReviewSubmission,
  chooseNode,
  completeReview,
  extractAcceptanceCriteria,
  grantedPermissions,
  isRunInProgress,
  latestImplementationRun,
  latestReview,
  type Project,
  type Review,
  type Run,
  type RunKind,
  resolveProfile,
  reviewNeeded,
  reviewProfile,
  setsEnforced,
  systemTransition,
  type Ticket,
  ticketBrief,
} from "@herdr-board/core";
import { followIntegration, raiseAutoDone, raisePrNotice } from "../forge/pull-requests.ts";
import { canTakeRuns, type NodesResponse } from "../nodes/service.ts";
import type { NodeSpec, Topology } from "../nodes/topology.ts";
import { runCommand } from "../sandbox/omac.ts";
import type { Store } from "../store/store.ts";
import { transitionContext } from "../views/tickets.ts";
import {
  type AccountRouting,
  accountWait,
  handoffNote,
  handoffOf,
  linkHandoff,
  noteUnroutable,
  type RoutingNotes,
  requireAccount,
  routingRecord,
} from "./accounts.ts";
import { endRun, killAgent } from "./actions.ts";
import { prepareReviewCheckout, ticketBranch } from "./checkout.ts";
import {
  hasEffect,
  type IntegrateOptions,
  integrateTicket,
  integrationFallback,
  integrationPlan,
  moveTurn,
  raiseIntegrationFailed,
  warnOnAutoDone,
} from "./integrate.ts";
import {
  capacityFor,
  isCapabilityReason,
  placeTicket,
  worktreeNode,
  worktreeNodeLacks,
} from "./placement.ts";
import { renderTask } from "./prompts.ts";
import { type SignedOut, signedOutFor } from "./sign-in.ts";
import {
  checkSandbox,
  deliver,
  endStart,
  grantBridgeCode,
  launch,
  movedAway,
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
import { SubmitError } from "./submit.ts";

/** A ticket whose review run can start now, and where. */
export interface ReviewCandidate {
  ticket: Ticket;
  /** The profile of the state's `review` effect. */
  profile: string;
  node: NodeSpec;
}

export interface ReviewPlanOptions extends RoutingNotes {
  topology: Topology;
  /** The latest node check; without one no node is known to be reachable. */
  reachability: NodesResponse | undefined;
  /**
   * Collects the tickets that wait because no node has what their run needs
   * (§7.3), or its agent is signed out there (§7.8), with the reason of
   * their notice; the caller raises it.
   */
  waiting?: { ticket: Ticket; reason: string }[] | undefined;
  /** The time, for the accounts' marks (§7.11); now by default. */
  now?: Date | undefined;
  /** The accounts marked unavailable after a usage limit (§7.11); none by default. */
  accountMarks?: readonly AccountMark[] | undefined;
}

/**
 * Whether a ticket's run of `kind` with `profile` waits for an account of
 * the pool (§7.11): no account fits it now. It then stays where it is; when
 * none ever could, it is added to `options.unroutable`.
 */
export function waitsForAccount(
  store: Store,
  project: Project,
  ticket: Ticket,
  kind: "implement" | "review",
  profile: string,
  options: Pick<ReviewPlanOptions, "now" | "accountMarks" | "unroutable" | "accountWaits">,
): boolean {
  const refused = accountWait(store, project, {
    kind,
    ticket,
    profile: resolveProfile(profile, store.global, project),
    now: options.now ?? new Date(),
    marks: options.accountMarks,
  });
  return noteUnroutable(options, project.slug, ticket, kind, refused) !== undefined;
}

/** Whether the agent of a ticket's run is signed out on `node` (§7.8). */
function ticketRunSignedOut(
  store: Store,
  project: Project,
  ticket: Ticket,
  kind: RunKind,
  profile: string,
  node: string,
  options: ReviewPlanOptions,
): SignedOut | undefined {
  return signedOutFor({ ...options, store }, project, {
    kind,
    ticket,
    profile,
    node,
    now: options.now ?? new Date(),
    marks: options.accountMarks,
  });
}

/**
 * Whether a ticket's run of `kind` would stop at its agent's sign-in screen
 * on `node` (§7.8), so it waits; `options.waiting` gets the reason, unless a
 * run's own item says so.
 */
export function waitsForSignIn(
  store: Store,
  project: Project,
  ticket: Ticket,
  kind: "implement" | "review",
  profile: string,
  node: NodeSpec,
  options: ReviewPlanOptions,
): boolean {
  const out = ticketRunSignedOut(store, project, ticket, kind, profile, node.name, options);
  if (out === undefined) return false;
  if (!out.shown) options.waiting?.push({ ticket, reason: out.reason });
  return true;
}

/**
 * The node a ticket's review runs on: the node of its latest implementation
 * run, whose clone has the ticket's branch; else the node chosen as for an
 * implementation run (§7.3), for a ticket the person moved into review.
 */
export function reviewNode(store: Store, project: Project, ticket: Ticket): string {
  return (
    latestImplementation(store, project, ticket)?.node ??
    chooseNode(ticket, project, store.global).node
  );
}

/**
 * The node a ticket's review or rework run goes to, when it can take the run
 * now: where its worktree is (its latest implementation run's node), which
 * must have what the ticket's runs need (§7.3); without a worktree, the node
 * chosen as for an implementation run, for a run with `profile`. A reachable, ready worker; a ticket
 * that waits for a missing capability goes to `options.waiting`.
 */
export function runNode(
  store: Store,
  project: Project,
  ticket: Ticket,
  options: ReviewPlanOptions,
  kind: RunKind,
  profile: string,
  replaced: ReadonlySet<string>,
): NodeSpec | undefined {
  const { topology, reachability } = options;
  const worktree = worktreeNode(store, topology, project, ticket);
  let node: NodeSpec;
  if (worktree) {
    const lacks = worktreeNodeLacks(store, project, ticket, worktree);
    if (lacks !== undefined) {
      options.waiting?.push({ ticket, reason: lacks });
      return undefined;
    }
    node = worktree;
  } else {
    const placement = placeTicket(topology, store, project, ticket, reachability, {
      hasRoom: (n) => capacityFor(store, topology, project, kind, n, replaced) === true,
      signedOut: (n) =>
        ticketRunSignedOut(store, project, ticket, kind, profile, n, options) !== undefined,
    });
    if (!placement.ok) {
      if (!placement.unchecked && isCapabilityReason(placement.reason)) {
        options.waiting?.push({ ticket, reason: placement.reason });
      }
      return undefined;
    }
    node = placement.node;
  }
  if (!node.roles.includes("worker")) return undefined;
  const seen = reachability?.nodes.find((n) => n.node === node.name);
  return seen && canTakeRuns(seen) ? node : undefined;
}

function implementations(store: Store, project: Project, ticket: Ticket): Run[] {
  return store
    .runs()
    .filter((r) => r.kind === "implement" && r.project === project.slug && r.ticket === ticket.key);
}

function latestImplementation(store: Store, project: Project, ticket: Ticket): Run | undefined {
  return latestImplementationRun(implementations(store, project, ticket));
}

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
  const submitted = implementations(store, project, ticket)
    .map((r) => r.submitted_at)
    .filter((at): at is string => at !== undefined)
    .reduce<string | undefined>(
      (latest, at) => (latest === undefined || Date.parse(at) > Date.parse(latest) ? at : latest),
      undefined,
    );
  return submitted ?? new Date(0).toISOString();
}

/**
 * The commit a ticket's review reads (§8.2.1): the one its latest
 * implementation run submitted (recorded before the submission moves the
 * ticket, so it is there when the review starts), when that submission is
 * what brought the ticket into the state. Undefined for a ticket that
 * arrived otherwise (the person moved it), which is reviewed at the head of
 * its branch.
 */
export function submittedCommit(
  store: Store,
  project: Project,
  ticket: Ticket,
): string | undefined {
  const latest = latestImplementation(store, project, ticket);
  if (latest?.head === undefined) return undefined;
  const at = latest.submitted_at;
  if (at !== undefined && Date.parse(at) < Date.parse(reviewSince(store, project, ticket))) {
    return undefined;
  }
  return latest.head.slice(latest.head.lastIndexOf("@") + 1) || undefined;
}

/**
 * The project's next review run (§8.2): the first ticket, in key order, in a
 * state with a `review` effect that has had no review run since it entered
 * that state, whose node is a reachable worker with room. Nothing starts
 * while the project's `max_reviewers` are busy (§7.4); a reviewer of the same
 * ticket resting after its review doesn't count, since the new round ends
 * it. A ticket whose node can't take the run waits.
 */
export function planReview(
  store: Store,
  project: Project,
  options: ReviewPlanOptions,
): ReviewCandidate | undefined {
  const { topology } = options;
  const runs = store.runs().filter((r) => r.project === project.slug);
  // A reviewer resting after its review (§7.8) ends when its ticket's next
  // round starts (§8.2), so it doesn't hold that round back.
  const resting = (key?: string) =>
    new Set(
      runs
        .filter(
          (r) =>
            r.kind === "review" &&
            isRunInProgress(r) &&
            r.submitted_at !== undefined &&
            (key === undefined || r.ticket === key),
        )
        .map((r) => r.id),
    );
  if (capacityFor(store, topology, project, "review", undefined, resting()) !== true) {
    return undefined;
  }
  const reviews = store.reviews(project.slug);
  for (const ticket of store.tickets(project.slug)) {
    if (awaitsAcceptance(ticket)) continue;
    const since = reviewSince(store, project, ticket);
    const needed = reviewNeeded(ticket, project.workflow, runs, since);
    if (!needed) continue;
    // Reviewed since it entered the state: it waits for its move
    // ({@link settleReviews}), not for another review.
    if (reviewedSince(reviews, ticket.key, since)) continue;
    const replaced = resting(ticket.key);
    const node = runNode(store, project, ticket, options, "review", needed.profile, replaced);
    if (!node) continue;
    if (capacityFor(store, topology, project, "review", undefined, replaced) !== true) continue;
    if (capacityFor(store, topology, project, "review", node.name, replaced) !== true) continue;
    if (waitsForAccount(store, project, ticket, "review", needed.profile, options)) continue;
    if (waitsForSignIn(store, project, ticket, "review", needed.profile, node, options)) continue;
    return { ticket, profile: needed.profile, node };
  }
  return undefined;
}

/**
 * `.board/ticket.md` for a reviewer (§8.1): the ticket with its acceptance
 * criteria and the commits to compare, without the implementer's summary or
 * earlier reviews.
 */
export function reviewBrief(
  store: Store,
  project: Project,
  ticket: Ticket,
  diff: { base: string; head: string },
  /** The hand-off note of a run that took over after a usage limit (§7.11). */
  handoff?: string,
): string {
  return ticketBrief({
    ticket,
    project: { slug: project.slug, name: project.name },
    branch: ticketBranch(ticket.key),
    dependencies: (ticket.depends_on ?? []).map((key) => {
      const dep = store.ticket(project.slug, key);
      return { key, title: dep?.title ?? null, status: dep?.status ?? null };
    }),
    review: null,
    diff,
    ...(handoff ? { handoff } : {}),
  });
}

/**
 * Starts a review run (§8.2):
 *
 * 1. records the run (`review`, `starting`) with a new run token;
 * 2. ends the ticket's earlier review runs still under way (an agent resting
 *    after its submission, §7.8), whose folder the new round replaces;
 * 3. prepares a separate worktree detached at the submitted commit (§8.2),
 *    with the reviewer's brief, and records the base and head;
 * 4. starts the profile's command there, without a parent and with the
 *    run's labels and environment (§7.6), and delivers the task.
 *
 * The ticket doesn't move. A failure fails the run with its `error`; the
 * ticket stays in its review state, and the inbox shows `agent_stopped`. A
 * ticket that has left that state since it was planned, or leaves it before
 * the reviewer runs, cancels the run ({@link movedAway}).
 */
export async function startReviewRun(
  base: StartRunOptions,
  project: Project,
  candidate: ReviewCandidate & {
    /** The commit to review; the submitted one ({@link submittedCommit}) by default. */
    commit?: string;
    /** The account, already chosen (a hand-off routes before it starts); routed here by default. */
    routing?: AccountRouting;
    /** The review run this one takes over from after a usage limit (§7.11). */
    handoff?: Run;
  },
): Promise<StartRunResult> {
  const { store, runtime, now } = base;
  const { ticket, node, profile: profileName, handoff } = candidate;
  const options: StartRunOptions = {
    ...base,
    dropped:
      base.dropped ?? ((run) => movedAway(store, run, (t) => leftReview(store, project, t, run))),
  };
  const resolved = resolveProfile(profileName, store.global, project);
  const routing =
    candidate.routing ??
    (resolved &&
      requireAccount(store, project, {
        kind: "review",
        ticket,
        profile: resolved,
        now: now(),
        marks: options.accountMarks?.(),
      }));
  const credential = newCredential(resolved?.sandbox);
  const sandbox = resolved?.sandbox;
  let run: Run = await store.writeRun(
    {
      id: newRunId(store),
      kind: "review",
      project: project.slug,
      ticket: ticket.key,
      profile: profileName,
      node: node.name,
      terminal: null,
      worktree: null,
      branch: null,
      state: "starting",
      ...routingRecord(routing),
      ...(handoff !== undefined ? { handed_off_from: handoff.id } : {}),
      started_at: now().toISOString(),
      ended_at: null,
      // Review runs are always read-only, whatever the ticket asks for (§7.12).
      permissions: grantedPermissions("review", ticket, project, setsEnforced(sandbox)),
    },
    storedCredential(credential),
  );
  if (handoff !== undefined) await linkHandoff(store, handoff, run);
  const due = <T>(step: Promise<T>) => whileDue(options, run, step);
  try {
    const profile = routing?.profile ?? resolved;
    if (!profile) throw new Error(`no agent profile named ${profileName}`);
    const task = await due(
      renderTask(
        profile,
        {
          kind: "review",
          ticket: { key: ticket.key, title: ticket.title },
          project: { name: project.name },
          ...(handoff !== undefined ? { handoff: handoffOf(handoff) } : {}),
          ...promptPermissions(store, run),
        },
        options.configDir,
      ),
    );
    await due(checkSandbox(runtime, profile, node.name));

    await due(endEarlierReviews(options, run));
    const checkout = await prepareReviewCheckout(runtime, {
      node: node.name,
      aliases: nodeAliases(options.topology, node, reviewNode(store, project, ticket)),
      project,
      ticket: ticket.key,
      worktreeRoot: store.global?.worktree_root,
      brief: (diff) => reviewBrief(store, project, ticket, diff, handoff && handoffNote(handoff)),
      commit: candidate.commit ?? submittedCommit(store, project, ticket),
    });
    run = await store.updateRun(run.id, (current) => ({
      ...current,
      worktree: checkout.worktree,
      branch: checkout.branch,
      base: `${checkout.base.ref.replace(/^origin\//, "")}@${checkout.base.commit}`,
      head: `${checkout.branch}@${checkout.head}`,
    }));

    await due(grantBridgeCode(store, run, credential, now()));
    const engineUrl =
      typeof options.engineUrl === "function" ? options.engineUrl(node) : options.engineUrl;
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

/**
 * Whether the ticket has left the review `run` was started for (§8.2): it is
 * in a state without a `review` effect, or came back to one since, which
 * gets a run of its own.
 */
function leftReview(store: Store, project: Project, ticket: Ticket, run: Run): boolean {
  const current = store.project(project.slug) ?? project;
  return (
    reviewProfile(current.workflow, ticket.status) === undefined ||
    Date.parse(run.started_at) < Date.parse(reviewSince(store, current, ticket))
  );
}

/**
 * Ends the ticket's earlier review runs that are still under way, before the
 * new round replaces their worktree: an agent resting after its submission
 * (§7.8) ends as `submitted`, any other as `cancelled` ({@link endRun}).
 */
async function endEarlierReviews(options: StartRunOptions, current: Run): Promise<void> {
  const { store, runtime, now } = options;
  const earlier = store
    .runs()
    .filter(
      (r) =>
        r.kind === "review" &&
        r.project === current.project &&
        r.ticket === current.ticket &&
        r.id !== current.id &&
        isRunInProgress(r),
    );
  for (const run of earlier) {
    if (run.submitted_at === undefined) {
      await endRun(options, run);
      continue;
    }
    await killAgent(runtime, run);
    await store.updateRun(run.id, (latest) =>
      isRunInProgress(latest)
        ? { ...latest, state: "submitted", ended_at: latest.ended_at ?? now().toISOString() }
        : undefined,
    );
  }
}

export interface ReviewSubmitResult {
  review: Review;
  run: Run;
  ticket: Ticket;
}

/**
 * Stores a review run's result (`board review submit`, §8.2): only the
 * ticket's own review run may submit, once, while the ticket is still in a
 * state with a `review` effect. The body is checked against §5.4; a `pass`
 * with a `blocker` or `major` finding or an unmet criterion is stored as a
 * `reject` with the reasons in `verdict_note`. The round is the ticket's
 * next; the run records `submitted_at` and stays unfinished until its agent
 * goes idle (§7.8). The criteria must name each of the ticket's acceptance
 * criteria. The ticket then takes the `system` transition the review allows
 * ({@link moveAfterReview}), integrating its branch first when it closes
 * (`integrate`: the node runtime; without one the branch can't integrate).
 * Throws a {@link SubmitError}.
 */
export async function submitReview(
  store: Store,
  integrate: IntegrateOptions | undefined,
  run: Run,
  key: string,
  body: unknown,
  now: Date,
): Promise<ReviewSubmitResult> {
  if (run.kind !== "review" || run.ticket !== key) {
    throw new SubmitError("not_submittable", `run ${run.id} can't submit a review of ${key}`, {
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
  const ticket = project && store.ticket(project.slug, key);
  if (!project || !ticket) {
    throw new SubmitError("not_submittable", `${key} can't be found`, { ticket: key });
  }
  // The check's answer names the criteria, which no run reads yet (§14.7).
  if (awaitsAcceptance(ticket)) {
    throw new SubmitError("not_in_review", `${key} can't be reviewed now: ${ACCEPTANCE_WAIT}`, {
      ticket: key,
      status: ticket.status,
    });
  }
  const expected = (extractAcceptanceCriteria(ticket.body) ?? []).map((c) => c.text);
  const checked = checkReviewSubmission(body, key, expected);
  if (!checked.ok) {
    throw new SubmitError(
      "invalid_review",
      `the review is invalid: ${checked.problems
        .map((p) => (p.field ? `${p.field}: ${p.message}` : p.message))
        .join("; ")}`,
      { problems: checked.problems },
    );
  }
  if (run.base === undefined || run.head === undefined) {
    throw new SubmitError("no_worktree", "the run has no worktree yet", { run: run.id });
  }
  if (reviewProfile(project.workflow, ticket.status) === undefined) {
    throw new SubmitError(
      "not_in_review",
      `${key} is no longer in review (it is in ${ticket.status})`,
      {
        ticket: key,
        status: ticket.status,
      },
    );
  }
  const { base, head } = run;
  const review = await store.addReview(
    project.slug,
    key,
    (round) =>
      completeReview(checked.submission, {
        ticket: key,
        round,
        run: run.id,
        profile: run.profile,
        base,
        head,
        submitted: now.toISOString(),
      }),
    `agent:${run.id}`,
  );
  const updated = await store.updateRun(run.id, (current) => ({
    ...current,
    submitted_at: now.toISOString(),
  }));
  const moved = await moveAfterReview(store, project, key, now, integrate);
  return { review, run: updated, ticket: moved };
}

/** Thrown inside a ticket update to leave the ticket as it is. */
class Unmoved extends Error {}

/**
 * Takes the `system` transition the new review allows (§8.2 step 4, §6.4):
 * in the default workflow back to `in_progress` for a rework run (§8.3), to
 * `human_review`, or to `done` when the review policy closes the ticket
 * without a human (§8.4), which raises an `auto_done` notice. A state with
 * an `integrate` effect is entered only once the branch has integrated
 * (§8.5); if it doesn't, the ticket goes to human review instead
 * ({@link integrationFallback}) with an `integration_failed` notice. A
 * ticket that has left its review state, or has no such transition, stays;
 * one that left it while its branch was merged gets a `pr_merged` notice.
 * One ticket's moves take turns ({@link moveTurn}). Returns the ticket as it
 * is afterwards.
 */
export function moveAfterReview(
  store: Store,
  project: Project,
  key: string,
  now: Date,
  integrate: IntegrateOptions | undefined,
): Promise<Ticket> {
  return moveTurn(project.slug, key, () => moveAfterReviewNow(store, project, key, now, integrate));
}

async function moveAfterReviewNow(
  store: Store,
  project: Project,
  key: string,
  now: Date,
  integrate: IntegrateOptions | undefined,
): Promise<Ticket> {
  const unmoved = () => store.ticket(project.slug, key) as Ticket;
  const p = store.project(project.slug) ?? project;
  const current = store.ticket(p.slug, key);
  if (!current || reviewProfile(p.workflow, current.status) === undefined) return unmoved();
  // The system's transitions after a verdict carry no `capacity` guard in
  // the default workflow; a rework run waits for room anyway (§7.4).
  const next = (ticket: Ticket) =>
    systemTransition(ticket, transitionContext(store, p, ticket, true, now))?.to;
  const planned = next(current);
  if (planned === undefined) return unmoved();

  let to = planned;
  let failure: string | undefined;
  let warning: string | undefined;
  let integrated = false;
  /** Whether the branch is in the base now, without a pull request to follow (`merge`). */
  let merged = false;
  if (hasEffect(p.workflow, planned, "integrate") && integrationPlan(store, p, current)) {
    const outcome = integrate
      ? await integrateTicket(integrate, store, p, current, { now })
      : ({ ok: false, reason: "the engine has no node runtime to integrate the branch" } as const);
    if (!outcome.ok) {
      failure = outcome.reason;
      to = integrationFallback(p.workflow, current.status);
    } else {
      integrated = outcome.result !== "skipped";
      merged = integrated && outcome.pullRequest === undefined;
      warning = outcome.warning;
    }
  }

  let moved: Ticket = current;
  if (to !== current.status) {
    try {
      moved = await store.updateTicket(
        p.slug,
        key,
        (latest) => {
          // Moved meanwhile: leave it. A branch that integrated is followed
          // by its move even if an edit changed the guards meanwhile, since
          // the merge can't be taken back; otherwise the guards decide again.
          if (latest.status !== current.status) throw new Unmoved();
          if (!integrated && next(latest) !== planned) throw new Unmoved();
          return { ...latest, status: to, updated: now.toISOString() };
        },
        "system",
      );
    } catch (error) {
      if (!(error instanceof Unmoved)) throw error;
      if (merged) await noteMergedAnyway(store, p, key, warning, now);
      return unmoved();
    }
  }
  if (failure !== undefined) {
    await raiseIntegrationFailed(store, p.slug, key, to, failure, now);
    return moved;
  }
  // Under merge and none the ticket passes through a state that integrates
  // at once; under pr it waits there for its pull request (§6.4, §8.5).
  if (hasEffect(p.workflow, to, "integrate")) {
    moved = (await followIntegration(store, p.slug, key, now, integrate?.runtime)) ?? moved;
  }
  // Closed without the person: in a done state directly, or through the
  // state that integrates (§8.2, §8.4). Under pr the poll raises it once
  // the pull request merged (followIntegration).
  const category = p.workflow.states.find((s) => s.id === moved.status)?.category;
  if (category === "done") await raiseAutoDone(store, p.slug, key, moved.status, now);
  if (warning !== undefined) await warnOnAutoDone(store, p.slug, key, warning, now);
  return moved;
}

/**
 * Says that a review's move merged the ticket's branch though the ticket had
 * been moved elsewhere meanwhile (§8.5): nobody asked for that merge, so
 * nothing else tells the person that the work is in the base. Under `pr` the
 * poll that follows the pull request says it. A `done` ticket needs no word.
 */
async function noteMergedAnyway(
  store: Store,
  project: Project,
  key: string,
  warning: string | undefined,
  now: Date,
): Promise<void> {
  const status = store.ticket(project.slug, key)?.status;
  const state = project.workflow.states.find((s) => s.id === status);
  if (status === undefined || state?.category === "done") return;
  const reason = `its review is done and its work is in the base, but the ticket was moved to ${state?.name ?? status} meanwhile and stays there`;
  await raisePrNotice(
    store,
    "pr_merged",
    project.slug,
    key,
    status,
    warning === undefined ? reason : `${reason}; ${warning}`,
    now,
  );
}

/** Whether the ticket's latest review came after `since`, when it entered its review state. */
function reviewedSince(reviews: readonly Review[], key: string, since: string): boolean {
  const latest = latestReview(reviews, key);
  return latest !== undefined && !(Date.parse(latest.submitted) < Date.parse(since));
}

/**
 * Moves on the tickets a review left in their review state (§8.2 step 4):
 * the review was stored, but the engine stopped, or the move failed, before
 * the ticket moved. A ticket in a state with a `review` effect whose latest
 * review came after it entered the state takes the transition now
 * ({@link moveAfterReview}), unless an `integration_failed` notice already
 * explains why it stays. Returns the tickets that moved.
 */
export async function settleReviews(
  store: Store,
  project: Project,
  now: Date,
  integrate: IntegrateOptions | undefined,
): Promise<Ticket[]> {
  const moved: Ticket[] = [];
  const reviews = store.reviews(project.slug);
  const notices = store.inbox().notices ?? [];
  for (const ticket of store.tickets(project.slug)) {
    if (reviewProfile(project.workflow, ticket.status) === undefined) continue;
    const entered = reviewSince(store, project, ticket);
    if (!reviewedSince(reviews, ticket.key, entered)) continue;
    const since = Date.parse(entered);
    const explained = notices.some(
      (n) =>
        n.kind === "integration_failed" &&
        n.project === project.slug &&
        n.ticket === ticket.key &&
        n.status === ticket.status &&
        Date.parse(n.since) >= since,
    );
    if (explained) continue;
    const after = await moveAfterReview(store, project, ticket.key, now, integrate);
    if (after.status !== ticket.status) moved.push(after);
  }
  return moved;
}

/**
 * Ends the review runs whose ticket has left the state they review, before
 * they submit (§8.2): the person moved it on, or it was deleted. Each is
 * ended as `cancelled` ({@link endRun}), which frees its `max_reviewers`
 * slot; its review would be refused anyway. A reviewer resting after its
 * review is left to finish (§7.8), and one still starting is ended by a
 * later call. Returns the runs it ended.
 */
export async function endStrandedReviews(
  options: Pick<StartRunOptions, "store" | "runtime" | "now">,
  project: Project,
): Promise<Run[]> {
  const { store } = options;
  const ended: Run[] = [];
  for (const run of store.runs()) {
    if (run.kind !== "review" || run.project !== project.slug || run.ticket === null) continue;
    if (!isRunInProgress(run) || run.submitted_at !== undefined || run.terminal === null) continue;
    const ticket = store.ticket(project.slug, run.ticket);
    if (ticket && reviewProfile(project.workflow, ticket.status) !== undefined) continue;
    ended.push(await endRun(options, run));
  }
  return ended;
}
