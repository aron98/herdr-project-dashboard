/**
 * Review runs (§8.1, §8.2): on entering a state with a `review` effect
 * (`agent_review` in the default workflow), the engine starts a review run in
 * a separate worktree at the submitted commit. The reviewer sees the ticket
 * and the diff only, and its token can do nothing but read its ticket and
 * project and submit one review (§13.2), which the engine checks, completes
 * and stores as `reviews/<KEY>/round-<n>.json` (§5.4).
 */
import {
  checkReviewSubmission,
  chooseNode,
  completeReview,
  isRunInProgress,
  type Project,
  type Review,
  type Run,
  resolveProfile,
  reviewNeeded,
  reviewProfile,
  type Ticket,
  ticketBrief,
} from "@herdr-board/core";
import { generateToken } from "../api/token.ts";
import type { NodesResponse } from "../nodes/service.ts";
import type { NodeSpec, Topology } from "../nodes/topology.ts";
import type { TerminalInfo } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
import { endRun, killAgent } from "./actions.ts";
import { prepareReviewCheckout, ticketBranch } from "./checkout.ts";
import { capacityFor, findNode } from "./placement.ts";
import { renderTask } from "./prompts.ts";
import {
  deliver,
  newRunId,
  nodeAliases,
  runEnv,
  runLabels,
  type StartRunOptions,
  type StartRunResult,
} from "./start.ts";
import { SubmitError } from "./submit.ts";
import { runArgv } from "./task.ts";

/** A ticket whose review run can start now, and where. */
export interface ReviewCandidate {
  ticket: Ticket;
  /** The profile of the state's `review` effect. */
  profile: string;
  node: NodeSpec;
}

export interface ReviewPlanOptions {
  topology: Topology;
  /** The latest node check; without one no node is known to be reachable. */
  reachability: NodesResponse | undefined;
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

function implementations(store: Store, project: Project, ticket: Ticket): Run[] {
  return store
    .runs()
    .filter((r) => r.kind === "implement" && r.project === project.slug && r.ticket === ticket.key);
}

function latestImplementation(store: Store, project: Project, ticket: Ticket): Run | undefined {
  return implementations(store, project, ticket).reduce<Run | undefined>(
    (best, r) => (best === undefined || r.started_at >= best.started_at ? r : best),
    undefined,
  );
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
 * while the project's `max_reviewers` are busy (§7.4). A ticket whose node
 * can't take the run waits.
 */
export function planReview(
  store: Store,
  project: Project,
  options: ReviewPlanOptions,
): ReviewCandidate | undefined {
  const { topology, reachability } = options;
  if (capacityFor(store, topology, project, "review", undefined) !== true) return undefined;
  const runs = store.runs().filter((r) => r.project === project.slug);
  for (const ticket of store.tickets(project.slug)) {
    const needed = reviewNeeded(
      ticket,
      project.workflow,
      runs,
      reviewSince(store, project, ticket),
    );
    if (!needed) continue;
    const node = findNode(topology, reviewNode(store, project, ticket));
    if (!node?.roles.includes("worker")) continue;
    if (reachability?.nodes.find((n) => n.node === node.name)?.reachable !== true) continue;
    if (capacityFor(store, topology, project, "review", node.name) !== true) continue;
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
 * ticket stays in its review state, and the inbox shows `agent_stopped`.
 */
export async function startReviewRun(
  options: StartRunOptions,
  project: Project,
  candidate: ReviewCandidate,
): Promise<StartRunResult> {
  const { store, runtime, now } = options;
  const { ticket, node, profile: profileName } = candidate;
  const token = generateToken();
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
      started_at: now().toISOString(),
      ended_at: null,
    },
    { token },
  );
  try {
    const profile = resolveProfile(profileName, store.global, project);
    if (!profile) throw new Error(`no agent profile named ${profileName}`);
    if (profile.sandbox !== "none") {
      throw new Error(`the ${profile.sandbox} sandbox (§7.9) isn't available in this version`);
    }
    const task = await renderTask(
      profile,
      {
        kind: "review",
        ticket: { key: ticket.key, title: ticket.title },
        project: { name: project.name },
      },
      options.configDir,
    );

    await endEarlierReviews(options, run);
    const checkout = await prepareReviewCheckout(runtime, {
      node: node.name,
      aliases: nodeAliases(options.topology, node, reviewNode(store, project, ticket)),
      project,
      ticket: ticket.key,
      worktreeRoot: store.global?.worktree_root,
      brief: (diff) => reviewBrief(store, project, ticket, diff),
      commit: submittedCommit(store, project, ticket),
    });
    run = await store.updateRun(run.id, (current) => ({
      ...current,
      worktree: checkout.worktree,
      branch: checkout.branch,
      base: `${checkout.base.ref.replace(/^origin\//, "")}@${checkout.base.commit}`,
      head: `${checkout.branch}@${checkout.head}`,
    }));

    const terminal: TerminalInfo = await runtime.start(node.name, runArgv(profile, task), {
      cwd: checkout.worktree,
      labels: runLabels(run),
      env: runEnv(
        run,
        token,
        typeof options.engineUrl === "function" ? options.engineUrl(node) : options.engineUrl,
      ),
    });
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
 * goes idle (§7.8). Throws a {@link SubmitError}.
 */
export async function submitReview(
  store: Store,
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
  const checked = checkReviewSubmission(body, key);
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
  const project = store.project(run.project);
  const ticket = project && store.ticket(project.slug, key);
  if (!project || !ticket) {
    throw new SubmitError("not_submittable", `${key} can't be found`, { ticket: key });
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
  return { review, run: updated, ticket };
}
