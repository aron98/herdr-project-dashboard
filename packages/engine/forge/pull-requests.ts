/**
 * The pull request lifecycle under `[integrate] mode = "pr"` (§8.5): the
 * forge follows the ticket.
 *
 * - **What the ticket did reaches the pull request:** the follower looks at
 *   each ticket and does what its pull request lacks (a reconciling pass, so
 *   a restart or a failure loses nothing): pushes an accepted submission and
 *   opens the draft (or updates it), posts each stored review and each of
 *   the person's decisions, marks it ready in human review, turns auto-merge
 *   off when the ticket leaves `merging`, and closes it when the ticket is
 *   cancelled. A step that fails holds no move of the ticket: it is tried
 *   again a minute later, then after a wait that doubles, up to six hours,
 *   with one `pr_failed` item that has the latest reason.
 * - **Merging:** entering a state with the `integrate` effect marks the pull
 *   request ready, reopens it, posts the person's approval and turns
 *   auto-merge on ({@link integratePullRequest}), before the ticket moves.
 * - **What the forge did reaches the ticket:** every `poll_interval` the
 *   engine reads the followed pull requests, one request per repository,
 *   and takes the system transitions their state allows (`integrated`,
 *   `pr_merged`, `pr_closed`), with the `pr_closed` and `pr_merged` items.
 * - **Rework from the forge:** a pull request in a state that integrates
 *   with failing required checks or a conflict gets a fix request
 *   (`reviews/<KEY>/fix-<n>.json`), its auto-merge off and the ticket moved
 *   back to its `active` state (`pr_fix_needed`), where the dispatcher
 *   starts a rework run; once `max_fix_runs` are used up, the ticket goes to
 *   human review with a `pr_blocked` item (`pr_fix_exhausted`). One that
 *   waits for something the board can't do stays, with a `pr_blocked` item.
 *   One that is only behind a base whose rules ask for an up-to-date branch
 *   gets no fix run: the forge merges the base into it, and the head that
 *   gives is the engine's own, which a later push may replace.
 */
import {
  ANY_STATE,
  checksRollup,
  type Decision,
  durationMs,
  extractAcceptanceCriteria,
  type Finding,
  type FixCheck,
  fixesSinceDecision,
  type Guard,
  type InboxNotice,
  isRunInProgress,
  latestDecision,
  latestFixRequest,
  latestReview,
  type Project,
  type PrRecord,
  pendingFix,
  type Review,
  type Run,
  systemTransition,
  type Ticket,
  type Transition,
  withoutOutsideComments,
} from "@herdr-board/core";
import { endRun, killAgent } from "../dispatch/actions.ts";
import { CleanupRetries } from "../dispatch/cleanup.ts";
import type { NodeRuntime } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
import { transitionContext } from "../views/tickets.ts";
import { type GitHubApp, GitHubError } from "./github/app.ts";
import type { GitHubAppService } from "./github/credentials.ts";
import {
  GitHubPulls,
  type PullCheck,
  type PullRequest,
  type RateLimit,
  type ReviewComment,
} from "./github/pulls.ts";
import { type NodeExec, originIsRepo, pushWithAppToken } from "./github/push.ts";
import { type GitHubRepo, repoName } from "./github/remote.ts";
import { currentRecord, latestSubmission, maxFixRuns, mergeMethod, prRepo } from "./integration.ts";

/** How often the follower looks at every ticket besides after changes. */
export const FOLLOW_INTERVAL_MS = 30_000;
/** `[github] poll_interval` by default (§8.5). */
export const DEFAULT_POLL_INTERVAL_MS = 60_000;
/** A pull request the engine just changed is read again this much later (§8.5). */
export const REPOLL_AFTER_CHANGE_MS = 10_000;
/** A forge whose polls fail this long is listed in `/v1/health` (§8.5). */
export const POLL_FAILING_MS = 10 * 60_000;
/** A branch update the forge accepted but that hasn't shown up is asked for again this much later. */
export const UPDATE_AGAIN_MS = 5 * 60_000;

/** The ticket's branch. */
function branchOf(key: string): string {
  return `board/${key}`;
}

/** The commit of a `<branch>@<commit>` reference. */
function commitOf(reference: string | undefined): string | undefined {
  const at = reference?.lastIndexOf("@") ?? -1;
  return at < 0 ? undefined : reference?.slice(at + 1);
}

// ── What the pull request says ───────────────────────────────────────────────

/** The pull request's title (§8.5). */
export function prTitle(ticket: Pick<Ticket, "key" | "title">): string {
  return `${ticket.key}: ${ticket.title}`;
}

/**
 * The pull request's body (§8.5): the ticket's body, its acceptance
 * criteria as a checklist (when the body doesn't have them as one), the
 * latest submission's summary, the linked issue it closes (`Closes #12`,
 * §14.3), and a last line naming the ticket. Comments from outside
 * `[sync] people` aren't the ticket's own words, and stay out (§14.4).
 */
export function prBody(
  ticket: Pick<Ticket, "key" | "body">,
  summary: string | undefined,
  issue?: string,
): string {
  const parts: string[] = [];
  const body = withoutOutsideComments(ticket.body).trim();
  if (body !== "") parts.push(body);
  const criteria = extractAcceptanceCriteria(ticket.body) ?? [];
  if (criteria.length > 0 && !/^\s*[-*] \[[ xX]\]/m.test(body)) {
    parts.push(
      `## Acceptance criteria\n\n${criteria.map((c) => `- [${c.checked ? "x" : " "}] ${c.text}`).join("\n")}`,
    );
  }
  if (summary !== undefined && summary.trim() !== "") parts.push(`## Summary\n\n${summary.trim()}`);
  if (issue !== undefined) parts.push(`Closes ${issue}`);
  parts.push(`herdr-board: ${ticket.key}`);
  return parts.join("\n\n");
}

/** How the pull request in `repo` names a linked ticket's issue: `#12`, or `owner/name#12`. */
export function closedIssue(
  project: Pick<Project, "sync">,
  ticket: Pick<Ticket, "external">,
  repo: GitHubRepo,
): string | undefined {
  const { external } = ticket;
  if (!project.sync || external?.adapter !== "github" || external.number === undefined) {
    return undefined;
  }
  const same = external.repo.toLowerCase() === repoName(repo).toLowerCase();
  return `${same ? "" : external.repo}#${external.number}`;
}

/** A finding's line in a review's body. */
function findingLine(finding: Finding, withPlace: boolean): string {
  const place =
    withPlace && finding.file !== undefined
      ? ` (\`${finding.file}${finding.line !== undefined ? `:${finding.line}` : ""}\`)`
      : "";
  const detail = finding.detail?.trim()
    ? `\n  ${finding.detail.trim().replace(/\n/g, "\n  ")}`
    : "";
  return `- **${finding.severity}**${place}: ${finding.title}${detail}`;
}

/**
 * An agent review as it is posted (§8.5): the body has the verdict first,
 * the risk, the criteria checklist with the evidence and the findings that
 * name no place in the diff (with their place, if any); a finding whose
 * `file:line` is in the diff becomes an inline comment there.
 */
export function reviewPost(
  review: Review,
  diff: ReadonlyMap<string, ReadonlySet<number>>,
): { body: string; comments: ReviewComment[] } {
  const comments: ReviewComment[] = [];
  const unplaced: Finding[] = [];
  for (const finding of review.findings) {
    if (
      finding.file !== undefined &&
      finding.line !== undefined &&
      diff.get(finding.file)?.has(finding.line)
    ) {
      const detail = finding.detail?.trim() ? `\n\n${finding.detail.trim()}` : "";
      comments.push({
        path: finding.file,
        line: finding.line,
        body: `**${finding.severity}**: ${finding.title}${detail}`,
      });
    } else {
      unplaced.push(finding);
    }
  }
  const verdict = review.verdict === "pass" ? "Agent review: pass" : "Agent review: reject";
  const lines = [
    `**${verdict}** (round ${review.round})`,
    "",
    `Risk: ${review.risk}`,
    ...(review.verdict_note ? ["", review.verdict_note] : []),
  ];
  if (review.criteria.length > 0) {
    lines.push("", "Acceptance criteria:", "");
    for (const c of review.criteria) {
      const evidence = c.evidence?.trim() ? `: ${c.evidence.trim()}` : "";
      lines.push(`- [${c.met ? "x" : " "}] ${c.text}${evidence}`);
    }
  }
  if (unplaced.length > 0) {
    lines.push("", "Findings:", "", ...unplaced.map((f) => findingLine(f, true)));
  }
  if (comments.length > 0) {
    lines.push("", `${comments.length} finding${comments.length === 1 ? "" : "s"} inline.`);
  }
  return { body: lines.join("\n"), comments };
}

/** How a decision reads when the App posts it for the person (Q7). */
export function decisionText(decision: Pick<Decision, "decision" | "comment">): string {
  const what =
    decision.decision === "approve"
      ? "Approved"
      : decision.decision === "changes"
        ? "Changes requested"
        : "Cancelled";
  const comment = decision.comment?.trim() ? `\n\n${decision.comment.trim()}` : "";
  return `**${what}** by the person in the board.${comment}`;
}

/** The `pr_blocked` item's text once the fix runs are used up (§8.5, §11). */
function exhaustedText(blocked: Blocked, base: string, max: number, url: string): string {
  const why =
    blocked.reason === "conflict"
      ? `has conflicts with ${base}`
      : `has failing required checks (${blocked.checks.map((c) => c.name).join(", ")})`;
  return `its pull request ${why}, and the ${max} fix run${max === 1 ? "" : "s"} since the person's latest decision are used up: ${url}`;
}

/**
 * Why the ticket can't follow its pull request's fix out of `status`: the
 * workflow has no system transition with `guard` from it (§6.4, §8.5).
 * `null` when it has one.
 */
function fixWay(project: Project, status: string, guard: Guard): string | null {
  const has = project.workflow.transitions.some(
    (t) =>
      (t.from === status || t.from === ANY_STATE) &&
      t.to !== status &&
      t.actor.includes("system") &&
      (t.guards ?? []).includes(guard),
  );
  if (has) return null;
  const name = project.workflow.states.find((s) => s.id === status)?.name ?? status;
  return `its pull request can't merge as it is, and the workflow has no system transition with ${guard} out of ${name} to take: the move is the person's`;
}

// ── Notices ──────────────────────────────────────────────────────────────────

/** Raises a notice, replacing the ticket's earlier one of the same kind (§11). */
export async function raisePrNotice(
  store: Store,
  kind: "pr_failed" | "pr_closed" | "pr_merged" | "pr_blocked",
  project: string,
  ticket: string,
  status: string,
  reason: string,
  now: Date,
): Promise<void> {
  const notice: InboxNotice = { kind, project, ticket, status, reason, since: now.toISOString() };
  try {
    await store.updateInbox((inbox) => {
      const others = (inbox.notices ?? []).filter(
        (n) => !(n.kind === kind && n.project === project && n.ticket === ticket),
      );
      const same = (inbox.notices ?? []).find(
        (n) =>
          n.kind === kind &&
          n.project === project &&
          n.ticket === ticket &&
          n.status === status &&
          n.reason === reason,
      );
      if (same !== undefined) return undefined;
      return { ...inbox, notices: [...others, notice] };
    });
  } catch {
    // An invalid runtime/inbox.json: the store reports the file.
  }
}

/** Drops the ticket's notices of `kind`: their cause is resolved. */
export async function dropPrNotice(
  store: Store,
  kind: "pr_failed" | "pr_closed" | "pr_blocked",
  project: string,
  ticket: string,
): Promise<void> {
  const has = (store.inbox().notices ?? []).some(
    (n) => n.kind === kind && n.project === project && n.ticket === ticket,
  );
  if (!has) return;
  try {
    await store.updateInbox((inbox) => ({
      ...inbox,
      notices: (inbox.notices ?? []).filter(
        (n) => !(n.kind === kind && n.project === project && n.ticket === ticket),
      ),
    }));
  } catch {
    // An invalid runtime/inbox.json: the store reports the file.
  }
}

// ── The forge's state reaches the ticket ─────────────────────────────────────

const INTEGRATION_GUARDS = new Set([
  "integrated",
  "pr_merged",
  "pr_closed",
  "pr_fix_needed",
  "pr_fix_exhausted",
]);

/** Whether a transition is one the ticket's integration decides. */
function followsIntegration(transition: Transition): boolean {
  return (transition.guards ?? []).some((g) => INTEGRATION_GUARDS.has(g));
}

/**
 * Takes the system transitions the ticket's integration allows now (§6.4,
 * §8.5): `merging → done` once integrated, `* → done` for a pull request
 * merged by hand (ending the ticket's runs still under way as `cancelled`),
 * `merging → human_review` for one closed without merging or whose fix runs
 * are used up, `merging → in_progress` for a fix request. Under `merge`
 * and `none` a ticket passes through `merging` at once. Returns the ticket
 * as it is afterwards.
 *
 * A run still starting (no terminal yet) is recorded `cancelled` at once,
 * so its submission is refused, and handed to `onStarting`, which ends its
 * agent once the terminal is known.
 */
export async function followIntegration(
  store: Store,
  slug: string,
  key: string,
  now: Date,
  runtime?: NodeRuntime | undefined,
  onStarting?: (run: Run) => void,
): Promise<Ticket | undefined> {
  for (let step = 0; step < 5; step += 1) {
    const project = store.project(slug);
    const ticket = project && store.ticket(slug, key);
    if (!project || !ticket) return ticket;
    const next = (current: Ticket) =>
      systemTransition(current, transitionContext(store, project, current, true, now));
    const transition = next(ticket);
    if (transition === undefined || !followsIntegration(transition)) return ticket;
    let moved: Ticket;
    try {
      moved = await store.updateTicket(
        slug,
        key,
        (current) => {
          const again = next(current);
          if (again?.to !== transition.to || current.status !== ticket.status) {
            throw new Unmoved();
          }
          return { ...current, status: transition.to, updated: now.toISOString() };
        },
        "system",
      );
    } catch (error) {
      if (error instanceof Unmoved) return store.ticket(slug, key);
      throw error;
    }
    if ((transition.guards ?? []).includes("pr_merged")) {
      // Merged by hand: its runs still under way end, and a submission
      // that arrives from one afterwards is refused (§8.5).
      for (const run of store.runs()) {
        if (run.project !== slug || run.ticket !== key || !isRunInProgress(run)) continue;
        if (run.terminal === null) {
          const ended = await store
            .updateRun(run.id, (current) =>
              !isRunInProgress(current) || current.terminal !== null
                ? undefined
                : { ...current, state: "cancelled", ended_at: now.toISOString() },
            )
            .catch(() => undefined);
          if (ended !== undefined && ended.state === "cancelled" && ended.terminal === null) {
            onStarting?.(ended);
          } else if (ended !== undefined && isRunInProgress(ended) && runtime !== undefined) {
            // Its terminal came in meanwhile.
            await endRun({ store, runtime, now: () => now }, ended).catch(() => undefined);
          }
          continue;
        }
        if (runtime === undefined) continue;
        await endRun({ store, runtime, now: () => now }, run).catch(() => undefined);
      }
    }
    if (
      (transition.guards ?? []).includes("integrated") &&
      project.workflow.states.find((s) => s.id === moved.status)?.category === "done"
    ) {
      await raiseAutoDone(store, slug, key, moved.status, now);
    }
    if (moved.status === ticket.status) return moved;
  }
  return store.ticket(slug, key);
}

class Unmoved extends Error {}

/**
 * Raises an `auto_done` notice for a ticket that reached its done state
 * without the person (§8.2, §8.4): no decision of theirs since its latest
 * review. Once per arrival.
 */
export async function raiseAutoDone(
  store: Store,
  slug: string,
  key: string,
  status: string,
  now: Date,
): Promise<void> {
  const review = store
    .reviews(slug)
    .filter((r) => r.ticket === key)
    .reduce<Review | undefined>(
      (a, r) => (a === undefined || r.round > a.round ? r : a),
      undefined,
    );
  if (review === undefined) return;
  const since = Date.parse(review.submitted);
  const decided = store
    .decisions(slug)
    .some((d) => d.ticket === key && !(Date.parse(d.at) < since));
  if (decided) return;
  const notice: InboxNotice = {
    kind: "auto_done",
    project: slug,
    ticket: key,
    status,
    since: now.toISOString(),
  };
  try {
    await store.updateInbox((inbox) => {
      const raised = (inbox.notices ?? []).some(
        (n) =>
          n.kind === "auto_done" &&
          n.project === slug &&
          n.ticket === key &&
          n.status === status &&
          !(Date.parse(n.since) < since),
      );
      return raised ? undefined : { ...inbox, notices: [...(inbox.notices ?? []), notice] };
    });
  } catch {
    // An invalid runtime/inbox.json: the ticket is closed all the same,
    // and the store reports the file.
  }
}

// ── Integrating: ready, approval, auto-merge ─────────────────────────────────

export interface PullRequestIntegration {
  ok: true;
  /** `auto_merge`: auto-merge is on (or the engine merges once it can); `merged`: it merged now. */
  result: "auto_merge" | "merged";
  pullRequest: string;
}

/**
 * The `integrate` effect under `pr` (§8.5 "Merging"), before the ticket
 * enters the state: the pull request is reopened if it was closed, marked
 * ready, the person's approval posted (`approval`), and auto-merge turned
 * on with `merge_method`. One that can merge at once is merged; in a
 * repository that doesn't allow auto-merge the engine merges once the poll
 * sees it mergeable. A pull request that doesn't exist yet, or a forge that
 * refuses a step, is a failure with the reason.
 */
export async function integratePullRequest(
  github: GitHubAppService | undefined,
  store: Store,
  project: Project,
  ticket: Pick<Ticket, "key">,
  options: { approval: boolean; now: Date },
): Promise<PullRequestIntegration | { ok: false; reason: string }> {
  const repo = prRepo(project, store.global);
  if (repo === undefined || github === undefined) {
    return { ok: false, reason: "the board's GitHub App isn't set up ([github], §12.1)" };
  }
  const state = await github.state();
  if (!state.configured) return { ok: false, reason: "[github] isn't set" };
  if (!state.ok) return { ok: false, reason: state.problem };
  const pulls = new GitHubPulls(state.app, repo);
  const key = ticket.key;
  try {
    const record = currentRecord(store, project.slug, key);
    let pull: PullRequest | undefined;
    if (record?.number !== undefined) pull = await pulls.get(record.number);
    else {
      const found = await pulls.findByHead(branchOf(key));
      if (found !== undefined && found.state !== "merged") pull = found;
    }
    if (pull === undefined) {
      return {
        ok: false,
        reason: `${key} has no pull request yet: it opens when the run's submission is pushed${
          (store.inbox().notices ?? []).some(
            (n) => n.kind === "pr_failed" && n.project === project.slug && n.ticket === key,
          )
            ? " (see its pr_failed item)"
            : ""
        }`,
      };
    }
    if (pull.state === "merged") {
      await saveRecord(store, project.slug, key, repo, pull);
      return { ok: true, result: "merged", pullRequest: pull.url };
    }
    if (pull.state === "closed") pull = await pulls.update(pull.number, { state: "open" });
    if (pull.draft) {
      await pulls.markReady(pull.id);
      pull = { ...pull, draft: false };
    }
    if (options.approval) {
      const token = await github.personToken();
      const decision = { decision: "approve" as const };
      if (token !== undefined) {
        await pulls.review(pull.number, { commit: pull.head, body: "", event: "APPROVE" }, token);
      } else {
        await pulls.review(pull.number, {
          commit: pull.head,
          body: decisionText(decision),
          event: "COMMENT",
        });
      }
    }
    const outcome = await pulls.enableAutoMerge(pull, mergeMethod(project));
    const merged = outcome === "merged";
    await store.prs.update(project.slug, key, (current) => ({
      ...(current ?? { repo: repoName(repo), reviews_posted: 0, decisions_posted: 0 }),
      ...recordFields(repo, pull as PullRequest),
      ...(merged
        ? { state: "merged" as const, merged_at: options.now.toISOString(), closed_at: null }
        : {}),
      auto_merge: outcome === "enabled",
      // Read before the approval: the next poll says what still holds it.
      merge_state: undefined,
      ...(outcome === "not_allowed" ? { merge_when_ready: true } : { merge_when_ready: false }),
      closed_by_board: false,
      ...(options.approval ? { approval_posted: true } : {}),
    }));
    return { ok: true, result: merged ? "merged" : "auto_merge", pullRequest: pull.url };
  } catch (error) {
    return { ok: false, reason: errorText(error) };
  }
}

/** The record's fields that come from the pull request itself. */
function recordFields(repo: GitHubRepo, pull: PullRequest): Partial<PrRecord> {
  return {
    repo: repoName(repo),
    number: pull.number,
    url: pull.url,
    id: pull.id,
    state: pull.state,
    draft: pull.draft,
    merged_at: pull.merged_at,
    closed_at: pull.closed_at,
    ...(pull.head !== "" ? { head: pull.head } : {}),
    auto_merge: pull.auto_merge,
  };
}

async function saveRecord(
  store: Store,
  slug: string,
  key: string,
  repo: GitHubRepo,
  pull: PullRequest,
): Promise<void> {
  await store.prs.update(slug, key, (current) => ({
    ...(current ?? { repo: repoName(repo), reviews_posted: 0, decisions_posted: 0 }),
    ...recordFields(repo, pull),
  }));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ── The follower ─────────────────────────────────────────────────────────────

export interface PullRequestFollowerOptions {
  store: Store;
  runtime: NodeRuntime;
  github: GitHubAppService;
  now?: () => Date;
  /** Between passes besides those after changes; {@link FOLLOW_INTERVAL_MS} by default. */
  intervalMs?: number;
  onError?: (error: unknown) => void;
}

/** A pull request the polls read, with its ticket and record as they were before the poll. */
interface Followed {
  project: Project;
  ticket: Ticket;
  record: PrRecord;
  repo: GitHubRepo;
}

/** A step of the lifecycle that the follower does for a ticket. */
type Step =
  | "push"
  | "open"
  | "review"
  | "ready"
  | "auto_merge"
  | "decision"
  | "close"
  | "merge"
  | "merged"
  | "fix"
  | "update";

/**
 * Steps that don't wait for the rate limit of the forge's API (§8.5): a push
 * goes over git, and its lookup of a branch update checks the limit itself.
 */
const UNLIMITED: ReadonlySet<Step> = new Set(["push", "merged"]);

/** What the step does, for the `pr_failed` reason. */
const STEP_TEXT: Record<Step, string> = {
  push: "pushing the submission",
  open: "opening or updating the pull request",
  review: "posting the review",
  ready: "marking the pull request ready",
  auto_merge: "turning auto-merge off",
  decision: "posting the decision",
  close: "closing the pull request",
  merge: "merging the pull request",
  merged: "moving the ticket after its pull request merged",
  fix: "taking a fix request from the pull request",
  update: "updating the pull request's branch from its base",
};

/** A check as the ticket's record keeps it, for the views (§8.5). */
function checkRun(check: PullCheck): NonNullable<PrRecord["check_runs"]>[number] {
  return {
    name: check.name,
    required: check.required,
    state: check.state,
    ...(check.url !== undefined ? { url: check.url } : {}),
  };
}

/** The `pr_failed` reason of a step that failed. */
const failedText = (step: Step, why: string) => `${STEP_TEXT[step]} failed: ${why}`;

/** Why a pull request can't merge as it is (§8.5): failing required checks, or a conflict. */
interface Blocked {
  reason: "checks" | "conflict";
  /** The failing required checks, for `checks`. */
  checks: PullCheck[];
}

/** How long a run cancelled while starting is watched for its terminal, to end its agent. */
const END_ON_START_MS = 15 * 60_000;

/** A forge waiting or failing, for `/v1/health` (§8.5, §13.3). */
export interface ForgeWait {
  forge: string;
  message: string;
}

export class PullRequestFollower {
  private timer: ReturnType<typeof setInterval> | undefined;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private repollTimer: ReturnType<typeof setTimeout> | undefined;
  private unsubscribe: (() => void) | undefined;
  private running: Promise<void> | undefined;
  private again = false;
  private stopped = true;
  private polling: Promise<void> | undefined;
  private readonly retries = new CleanupRetries();
  /** Failing steps by ticket (`project/key`). */
  private readonly failing = new Map<string, Set<Step>>();
  /** Steps the forge's rate limit cut short (`project/key:step`), until when they wait. */
  private readonly held = new Map<string, number>();
  /** Runs cancelled while still starting (a merge by hand): run id to when, to end their agent. */
  private readonly endOnStart = new Map<string, number>();
  /** Per repository: until when it waits (rate limit), and since when its polls fail. */
  private readonly repos = new Map<
    string,
    {
      waitUntil?: number | undefined;
      failingSince?: number | undefined;
      error?: string | undefined;
      nextAt?: number | undefined;
      /** Requests the poll under way has made, for spreading what is left of the budget. */
      requests?: number;
    }
  >();
  private readonly now: () => Date;
  private readonly onError: (error: unknown) => void;

  constructor(private readonly options: PullRequestFollowerOptions) {
    this.now = options.now ?? (() => new Date());
    this.onError = options.onError ?? ((error) => console.error("pull requests:", error));
  }

  /** Follows after every change, every interval, and polls every `poll_interval`, until {@link stop}. */
  start(): void {
    this.stopped = false;
    this.unsubscribe?.();
    this.unsubscribe = this.options.store.changes.subscribe((change) => {
      if (change.kind === "ticket" || change.kind === "inbox") this.poke();
    });
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = setInterval(() => this.poke(), this.options.intervalMs ?? FOLLOW_INTERVAL_MS);
    this.poke();
    this.schedulePoll(this.pollIntervalMs());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer !== undefined) clearInterval(this.timer);
    if (this.pollTimer !== undefined) clearTimeout(this.pollTimer);
    if (this.repollTimer !== undefined) clearTimeout(this.repollTimer);
    this.timer = undefined;
    this.pollTimer = undefined;
    this.repollTimer = undefined;
    await this.settled();
  }

  /** Whether a pass or a poll is under way: it may be merging (§4.6). */
  get busy(): boolean {
    return this.running !== undefined || this.polling !== undefined;
  }

  /** Resolves once the pass and poll under way are done; for tests. */
  async settled(): Promise<void> {
    while (this.running !== undefined || this.polling !== undefined) {
      await this.running?.catch(() => {});
      await this.polling?.catch(() => {});
    }
  }

  /** `[github] poll_interval`, 60 s by default. */
  private pollIntervalMs(): number {
    const set = this.options.store.global?.github?.poll_interval;
    return set === undefined ? DEFAULT_POLL_INTERVAL_MS : durationMs(set);
  }

  /** Asks for a pass; one under way is followed by one more. */
  poke(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.pass()
      .catch(this.onError)
      .finally(() => {
        this.running = undefined;
        if (this.again && !this.stopped) {
          this.again = false;
          this.poke();
        }
      });
  }

  /** One look at every ticket of every project whose tickets follow pull requests. */
  async pass(): Promise<void> {
    const { store } = this.options;
    await this.endStarted();
    for (const project of store.projects()) {
      const repo = prRepo(project, store.global);
      if (repo === undefined) continue;
      for (const ticket of store.tickets(project.slug)) {
        try {
          await this.follow(project, ticket, repo);
        } catch (error) {
          this.onError(error);
        }
      }
    }
  }

  /** Ends the agents of runs cancelled while starting, once their terminal is known. */
  private async endStarted(): Promise<void> {
    const { store, runtime } = this.options;
    const now = this.now().getTime();
    for (const [id, since] of this.endOnStart) {
      const run = store.run(id);
      if (run === undefined) {
        this.endOnStart.delete(id);
      } else if (run.terminal !== null) {
        this.endOnStart.delete(id);
        await killAgent(runtime, run).catch((error) => this.onError(error));
      } else if (now - since > END_ON_START_MS) {
        // Its start failed, or ended without a terminal.
        this.endOnStart.delete(id);
      }
    }
  }

  /** Hands a run cancelled while starting to {@link endStarted}. */
  private readonly onStarting = (run: Run): void => {
    this.endOnStart.set(run.id, this.now().getTime());
  };

  /** The repository's status: its rate-limit wait, and its polls' failures. */
  private repoStatus(repo: GitHubRepo) {
    const name = repoName(repo).toLowerCase();
    let status = this.repos.get(name);
    if (status === undefined) {
      status = {};
      this.repos.set(name, status);
    }
    return status;
  }

  /** Whether the forge asked the engine to wait (rate limit): nothing is sent to it until then. */
  private waiting(repo: GitHubRepo): boolean {
    const now = this.now();
    const until = this.repoStatus(repo).waitUntil;
    if (until !== undefined && now.getTime() < until) return true;
    // The budget is the issue sync's too: a wait it was told of counts (§14.6).
    return this.options.github.limits.waitUntil(repo.owner, now) !== undefined;
  }

  /** Whether `step` of the ticket may be tried now (it hasn't failed lately). */
  private due(id: string, step: Step): boolean {
    return this.retries.due(`${id}:${step}`, this.now());
  }

  /**
   * Runs a step; a failure is recorded with a `pr_failed` item and tried
   * again later, and stops the ticket's later steps for this pass.
   */
  private async step(
    project: Project,
    ticket: Ticket,
    step: Step,
    repo: GitHubRepo,
    work: () => Promise<void>,
  ): Promise<boolean> {
    const id = `${project.slug}/${ticket.key}`;
    if (!this.due(id, step)) return false;
    // Writes wait for the forge's rate limit as polls do (§8.5).
    if (!UNLIMITED.has(step) && this.waiting(repo)) return false;
    // One that met the limit on its way waits too, rather than starting over each pass.
    const held = this.held.get(`${id}:${step}`);
    if (held !== undefined && this.now().getTime() < held) return false;
    this.held.delete(`${id}:${step}`);
    try {
      await work();
    } catch (error) {
      if (error instanceof GitHubError && error.waitUntil !== undefined) {
        // The forge asks for a wait: not a failure, the step goes on after it.
        this.repoStatus(repo).waitUntil = error.waitUntil.getTime();
        this.held.set(`${id}:${step}`, error.waitUntil.getTime());
        return false;
      }
      this.retries.fail(`${id}:${step}`, this.now());
      const set = this.failing.get(id) ?? new Set<Step>();
      set.add(step);
      this.failing.set(id, set);
      await raisePrNotice(
        this.options.store,
        "pr_failed",
        project.slug,
        ticket.key,
        this.options.store.ticket(project.slug, ticket.key)?.status ?? ticket.status,
        failedText(step, errorText(error)),
        this.now(),
      );
      return false;
    }
    await this.succeeded(project, ticket, step);
    return true;
  }

  /**
   * Whether the ticket's branch update failed last: also before the engine
   * restarted, which only its `pr_failed` item still tells.
   */
  private updateFailed(slug: string, key: string): boolean {
    return (
      this.failing.get(`${slug}/${key}`)?.has("update") === true ||
      (this.options.store.inbox().notices ?? []).some(
        (n) =>
          n.kind === "pr_failed" &&
          n.project === slug &&
          n.ticket === key &&
          n.reason?.startsWith(failedText("update", "")),
      )
    );
  }

  /** The step worked, or is no longer needed: its `pr_failed` item goes unless another step fails. */
  private async succeeded(project: Project, ticket: Ticket, step: Step): Promise<void> {
    const id = `${project.slug}/${ticket.key}`;
    this.retries.succeed(`${id}:${step}`);
    const set = this.failing.get(id);
    set?.delete(step);
    if (set === undefined || set.size === 0) {
      // No step of the ticket is failing: its pr_failed item goes, also one
      // raised before the engine restarted, which `failing` doesn't know.
      // A refused push's item stays until the next submission (§8.5).
      this.failing.delete(id);
      const { store } = this.options;
      const refused = store.prs.get(project.slug, ticket.key)?.refused_run;
      if (
        refused === undefined ||
        refused !== latestSubmission(store, project.slug, ticket.key)?.id
      ) {
        await dropPrNotice(store, "pr_failed", project.slug, ticket.key);
      }
    }
  }

  /**
   * Posts a review at the commit it reviewed (§8.5). The forge refuses a
   * commit no longer in the pull request (a later submission rewrote the
   * branch) or an inline comment it can't place (422): the review is then
   * posted at the pull request's head with every finding in its body, saying
   * which commit it read, so it doesn't hold the ticket's later steps.
   */
  private async postReview(
    pulls: GitHubPulls,
    number: number,
    review: Review,
    diff: ReadonlyMap<string, ReadonlySet<number>>,
    record: PrRecord,
  ): Promise<void> {
    const reviewed = commitOf(review.head);
    const { body, comments } = reviewPost(review, diff);
    try {
      await pulls.review(number, {
        commit: reviewed ?? record.head ?? record.pushed ?? "",
        body,
        event: "COMMENT",
        comments,
      });
      return;
    } catch (error) {
      if (!(error instanceof GitHubError) || error.status !== 422) throw error;
    }
    const head = (await pulls.get(number)).head;
    const plain = reviewPost(review, new Map());
    const note =
      reviewed !== undefined && reviewed !== head
        ? `\n\nThis review read ${reviewed}, which is no longer the pull request's head.`
        : "";
    await pulls.review(number, { commit: head, body: `${plain.body}${note}`, event: "COMMENT" });
  }

  private async app(): Promise<GitHubApp> {
    // The latest state when it is recent: not the key files read again per ticket per pass.
    const state = await this.options.github.recentState();
    if (!state.configured) throw new Error("[github] isn't set");
    if (!state.ok) throw new Error(state.problem);
    return state.app;
  }

  /** Does what the ticket's pull request lacks (see the module's comment). */
  private async follow(project: Project, ticket: Ticket, repo: GitHubRepo): Promise<void> {
    const { store } = this.options;
    const slug = project.slug;
    const key = ticket.key;
    const run = latestSubmission(store, slug, key);
    if (run === undefined) return;
    const state = project.workflow.states.find((s) => s.id === ticket.status);
    const cancelled = state?.category === "cancelled";
    // A closed ticket pushes nothing and opens nothing: one that closed
    // without a pull request (under `merge`, or `none` before the App was
    // set up) keeps it that way (§8.5).
    const closed = cancelled || state?.category === "done";
    const raw = store.prs.get(slug, key);
    const record = currentRecord(store, slug, key);

    // 0. A merge the ticket hasn't followed yet.
    if (raw?.move_pending) {
      await this.step(project, ticket, "merged", repo, () =>
        this.settleMerge(project, key, raw.url ?? `#${raw.number ?? ""}`),
      );
      return;
    }

    // 1. The submission's push.
    if (
      !closed &&
      run.id !== record?.pushed_run &&
      run.id !== record?.refused_run &&
      record?.state !== "merged"
    ) {
      if (
        !(await this.step(project, ticket, "push", repo, () =>
          this.push(project, ticket, repo, run, raw, record),
        ))
      ) {
        return;
      }
    }

    // 2. The pull request opened, or updated for the submission.
    const pushed = store.prs.get(slug, key);
    if (
      pushed !== undefined &&
      pushed.pushed_run === run.id &&
      pushed.opened_run !== run.id &&
      !closed
    ) {
      if (
        !(await this.step(project, ticket, "open", repo, () =>
          this.open(project, ticket, repo, run),
        ))
      ) {
        return;
      }
    }

    const current = store.prs.get(slug, key);
    if (current?.number === undefined || current.id === undefined) return;
    const pulls = new GitHubPulls(await this.app(), repo);
    const number = current.number;
    const open = current.state === "open";

    // 3. Reviews stored since.
    const reviews = store
      .reviews(slug)
      .filter((r) => r.ticket === key && r.round > current.reviews_posted)
      .sort((a, b) => a.round - b.round);
    if (!open && reviews.length > 0) {
      // Stored while the pull request is closed or merged: out of date by
      // the time it could be posted, so not posted (§8.5).
      const last = reviews.at(-1)?.round ?? 0;
      await store.prs.update(slug, key, (r) =>
        r === undefined ? r : { ...r, reviews_posted: Math.max(r.reviews_posted, last) },
      );
    }
    if (open && reviews.length > 0) {
      const ok = await this.step(project, ticket, "review", repo, async () => {
        const diff = await pulls.diffLines(number);
        for (const review of reviews) {
          await this.postReview(pulls, number, review, diff, current);
          await store.prs.update(slug, key, (r) =>
            r === undefined
              ? r
              : { ...r, reviews_posted: Math.max(r.reviews_posted, review.round) },
          );
        }
        this.changed();
      });
      if (!ok) return;
    }

    // 4. Ready for review in human review, and in a state that integrates.
    const latest = store.ticket(slug, key) ?? ticket;
    const latestState = project.workflow.states.find((s) => s.id === latest.status);
    const notifies = (latestState?.on_enter ?? []).some((e) => e.effect === "notify");
    const integrates = (latestState?.on_enter ?? []).some((e) => e.effect === "integrate");
    if (
      open &&
      current.draft === true &&
      latestState?.category === "review" &&
      (notifies || integrates)
    ) {
      const ok = await this.step(project, ticket, "ready", repo, async () => {
        await pulls.markReady(current.id as string);
        await store.prs.update(slug, key, (r) =>
          // What the poll saw of the draft doesn't hold for a ready one.
          r === undefined ? r : { ...r, draft: false, merge_state: undefined },
        );
        this.changed();
      });
      if (!ok) return;
    }

    // 5. Auto-merge off once the ticket has left the state that integrates.
    if (open && (current.auto_merge || current.merge_when_ready) && !integrates) {
      const ok = await this.step(project, ticket, "auto_merge", repo, async () => {
        if (current.auto_merge) await pulls.disableAutoMerge(current.id as string);
        await store.prs.update(slug, key, (r) =>
          r === undefined ? r : { ...r, auto_merge: false, merge_when_ready: false },
        );
        this.changed();
      });
      if (!ok) return;
    }

    // 6. The person's decisions since.
    const decisions = store
      .decisions(slug)
      .filter((d) => d.ticket === key && d.number > current.decisions_posted)
      .sort((a, b) => a.number - b.number);
    if (decisions.length > 0) {
      const ok = await this.step(project, ticket, "decision", repo, async () => {
        for (const decision of decisions) {
          await this.postDecision(pulls, slug, key, decision);
        }
      });
      if (!ok) return;
    }

    // 7. Closed with the ticket cancelled other than by Cancel.
    const after = store.prs.get(slug, key);
    if (cancelled && after?.state === "open" && after.number !== undefined) {
      await this.step(project, ticket, "close", repo, async () => {
        await pulls.comment(
          number,
          `The ticket ${key} was moved to ${state?.name ?? ticket.status} in the board, so its pull request is closed.`,
        );
        await this.close(pulls, slug, key, number);
      });
    }
  }

  /** Posts a decision of the person's (§8.5) and records it posted. */
  private async postDecision(
    pulls: GitHubPulls,
    slug: string,
    key: string,
    decision: Decision,
  ): Promise<void> {
    const { store, github } = this.options;
    const record = store.prs.get(slug, key);
    if (record?.number === undefined) return;
    const number = record.number;
    const markPosted = (extra: Partial<PrRecord> = {}) =>
      store.prs.update(slug, key, (r) =>
        r === undefined
          ? r
          : { ...r, ...extra, decisions_posted: Math.max(r.decisions_posted, decision.number) },
      );
    if (record.state !== "open") {
      await markPosted();
      return;
    }
    if (decision.decision === "approve" && record.approval_posted) {
      // The integration posted it before the ticket moved.
      await markPosted({ approval_posted: false });
      return;
    }
    const token = await github.personToken();
    const commit = record.head ?? record.pushed ?? "";
    if (decision.decision === "cancel") {
      await pulls.comment(number, decisionText(decision), token);
      await this.close(pulls, slug, key, number);
      await markPosted();
      return;
    }
    if (token !== undefined) {
      await pulls.review(
        number,
        {
          commit,
          body: decision.comment?.trim() ? decision.comment.trim() : "",
          event: decision.decision === "approve" ? "APPROVE" : "REQUEST_CHANGES",
        },
        token,
      );
    } else {
      await pulls.review(number, { commit, body: decisionText(decision), event: "COMMENT" });
    }
    await markPosted({ approval_posted: false });
    this.changed();
  }

  private async close(pulls: GitHubPulls, slug: string, key: string, number: number) {
    const closed = await pulls.update(number, { state: "closed" });
    await this.options.store.prs.update(slug, key, (r) =>
      r === undefined
        ? r
        : {
            ...r,
            state: closed.state,
            closed_at: closed.closed_at ?? this.now().toISOString(),
            merged_at: closed.merged_at,
            auto_merge: false,
            closed_by_board: true,
          },
    );
    this.changed();
  }

  /**
   * Pushes the submitted commit to `board/<KEY>` from the run's node
   * (§8.5), with `--force-with-lease` against the run's expected head. A
   * push refused only for the engine's own branch updates, which landed
   * while the run was under way, is made again against their head; any
   * other the remote refuses (commits the board didn't push) isn't tried
   * again before the next submission.
   */
  private async push(
    project: Project,
    ticket: Ticket,
    repo: GitHubRepo,
    run: Run,
    raw: PrRecord | undefined,
    record: PrRecord | undefined,
  ): Promise<void> {
    const { store, runtime } = this.options;
    const slug = project.slug;
    const key = ticket.key;
    const branch = branchOf(key);
    const refuse = async (reason: string) => {
      await store.prs.update(slug, key, (r) => ({
        ...(r ?? { repo: repoName(repo), reviews_posted: 0, decisions_posted: 0 }),
        refused_run: run.id,
      }));
      await raisePrNotice(
        store,
        "pr_failed",
        slug,
        key,
        store.ticket(slug, key)?.status ?? ticket.status,
        reason,
        this.now(),
      );
    };
    const theirs = (why: string) =>
      `the pull request has commits the board didn't push, so the submission of run ${run.id} isn't pushed: join them on the forge or reset ${branch} there, then submit again (${why})`;
    if (run.diverged) {
      await refuse(theirs(`origin/${branch} had diverged from the run's branch when it started`));
      return;
    }
    const sha = commitOf(run.head);
    if (sha === undefined) throw new Error(`run ${run.id} records no submitted commit`);
    if (run.worktree === null) throw new Error(`run ${run.id} has no worktree to push from`);
    const worktree = run.worktree;
    const expected = run.expected_head ?? record?.pushed ?? "";
    const app = await this.app();
    const exec: NodeExec = (argv, execOptions) => runtime.exec(run.node, argv, execOptions);
    const pushOver = (head: string) =>
      pushWithAppToken(app, exec, {
        repo,
        clone: worktree,
        refspec: `${sha}:refs/heads/${branch}`,
        lease: { ref: `refs/heads/${branch}`, expected: head },
      });
    let pushed = await pushOver(expected);
    // One own update after the other: each is a head made from the last.
    for (
      let head: string | null | undefined = expected;
      !pushed.ok && pushed.refused && record !== undefined;
    ) {
      head = await this.ownHeadAfter(slug, key, repo, head, pushed.stale === true);
      if (head === null) {
        await refuse(
          `${branch} was deleted on the forge while run ${run.id} was under way, so its submission isn't pushed: the next submission makes the branch again`,
        );
        return;
      }
      if (head === undefined) break;
      pushed = await pushOver(head);
    }
    if (!pushed.ok && pushed.refused) {
      await refuse(theirs(pushed.reason));
      return;
    }
    if (!pushed.ok) throw new Error(pushed.reason);
    // The push went to the HTTPS address: move the clone's origin/<branch>
    // when `origin` is that repository, so it shows what was pushed.
    if (await originIsRepo(exec, worktree, repo)) {
      await runtime
        .exec(run.node, ["git", "-C", worktree, "update-ref", `refs/remotes/origin/${branch}`, sha])
        .catch(() => undefined);
    }
    const stale = raw !== undefined && record === undefined;
    const maxRound = Math.max(
      0,
      ...store
        .reviews(slug)
        .filter((r) => r.ticket === key)
        .map((r) => r.round),
    );
    const maxDecision = Math.max(
      0,
      ...store
        .decisions(slug)
        .filter((d) => d.ticket === key)
        .map((d) => d.number),
    );
    await store.prs.update(slug, key, (r) =>
      r === undefined || stale
        ? {
            // A new pull request: the rounds and decisions so far were the old one's.
            repo: repoName(repo),
            reviews_posted: stale ? maxRound : 0,
            decisions_posted: stale ? maxDecision : 0,
            pushed: sha,
            pushed_run: run.id,
          }
        : // It replaced the heads of the engine's own updates.
          { ...r, pushed: sha, pushed_run: run.id, update: null, own_heads: [] },
    );
  }

  /**
   * The head the engine's own branch update made from `head` (§8.5), when
   * a push over `head` was refused; `undefined` without one. An update no
   * poll has seen the outcome of yet is looked up first, unless the forge
   * asked for a wait: that throws its rate limit, so the push goes on after
   * it. When the pull request doesn't show what the push met (`stale`: the
   * branch isn't at `head`), the branch itself is read: `null` when it was
   * deleted, which the pull request may never show. A branch back at `head`
   * throws, so the push is tried again rather than refused.
   */
  private async ownHeadAfter(
    slug: string,
    key: string,
    repo: GitHubRepo,
    head: string,
    stale: boolean,
  ): Promise<string | null | undefined> {
    const { store } = this.options;
    const asked = store.prs.get(slug, key);
    const known = asked?.own_heads?.find((o) => o.from === head);
    if (known !== undefined) return known.head;
    if (asked?.update != null && asked.id !== undefined) {
      const until = this.repoStatus(repo).waitUntil;
      if (until !== undefined && this.waiting(repo)) {
        throw new GitHubError(
          "GitHub's rate limit: the branch update can't be looked up yet",
          429,
          new Date(until),
        );
      }
      const github = new GitHubPulls(await this.app(), repo);
      const { pulls } = await github.poll([asked.id]);
      const pull = pulls[0];
      if (pull !== undefined) await this.settleUpdate(slug, key, repo, pull);
      if (stale && store.prs.get(slug, key)?.update?.from === head) {
        const at = await github.branchHead(branchOf(key));
        if (at === undefined) {
          // Nothing is left for the update to land on.
          await store.prs.update(slug, key, (r) =>
            r?.update?.from !== head ? r : { ...r, update: null },
          );
          return null;
        }
        if (at.head === head || pull === undefined) {
          throw new Error("the branch update the board asked the forge for hasn't settled yet");
        }
        await this.settleUpdate(slug, key, repo, { ...pull, ...at });
      }
    }
    return store.prs.get(slug, key)?.own_heads?.find((o) => o.from === head)?.head;
  }

  /**
   * What became of the branch update the engine asked the forge for (§8.5):
   * a head that is a merge of the base whose first parent is the head
   * before the update is recorded as the engine's own; any other new head
   * is someone's. Nothing changes while the head is still the one before.
   */
  private async settleUpdate(
    slug: string,
    key: string,
    repo: GitHubRepo,
    pull: PullRequest,
  ): Promise<void> {
    const { store } = this.options;
    const update = store.prs.get(slug, key)?.update;
    if (update == null || pull.head === "" || pull.head === update.from) return;
    if (pull.parents === undefined) return;
    const [first, second, ...more] = pull.parents;
    let own = first === update.from && second !== undefined && more.length === 0;
    if (own && second !== update.base && second !== pull.base_sha) {
      // The base moved between the request and the merge, or since.
      own =
        pull.base !== undefined &&
        (await new GitHubPulls(await this.app(), repo).contains(pull.base, second as string));
    }
    await store.prs.update(slug, key, (r) =>
      r?.update?.from !== update.from
        ? r
        : {
            ...r,
            update: null,
            ...(own
              ? { own_heads: [...(r.own_heads ?? []), { head: pull.head, from: update.from }] }
              : {}),
          },
    );
  }

  /**
   * Opens the ticket's draft pull request at its first submission, or
   * updates it (title and body), reopening it if it was closed; a new one is
   * opened when the forge can't reopen it (§8.5).
   */
  private async open(project: Project, ticket: Ticket, repo: GitHubRepo, run: Run): Promise<void> {
    const { store } = this.options;
    const slug = project.slug;
    const key = ticket.key;
    const pulls = new GitHubPulls(await this.app(), repo);
    const record = store.prs.get(slug, key);
    const title = prTitle(ticket);
    const body = prBody(ticket, run.summary, closedIssue(project, ticket, repo));
    const base = project.base_branch ?? (await this.defaultBranch(repo));
    const opened = () => pulls.open({ head: branchOf(key), base, title, body, draft: true });
    let pull: PullRequest | undefined;
    let number = record?.number;
    if (number === undefined) {
      const found = await pulls.findByHead(branchOf(key));
      if (found !== undefined && found.state !== "merged") number = found.number;
    }
    if (number === undefined) {
      pull = await opened();
    } else {
      const known = await pulls.get(number);
      if (known.state === "merged") {
        pull = await opened();
      } else {
        try {
          pull = await pulls.update(number, {
            title,
            body,
            ...(known.state === "closed" ? { state: "open" as const } : {}),
          });
        } catch (error) {
          if (!(error instanceof GitHubError) || error.status !== 422 || known.state !== "closed") {
            throw error;
          }
          pull = await opened();
        }
      }
    }
    const fresh = pull.number !== record?.number;
    await store.prs.update(slug, key, (r) => ({
      ...(r ?? { repo: repoName(repo), reviews_posted: 0, decisions_posted: 0 }),
      ...recordFields(repo, pull as PullRequest),
      opened_run: run.id,
      closed_by_board: false,
      ...(fresh ? { auto_merge: false, merge_when_ready: false, approval_posted: false } : {}),
    }));
    this.changed();
  }

  private async defaultBranch(repo: GitHubRepo): Promise<string> {
    const app = await this.app();
    const answer = await app.request<{ default_branch?: string }>(
      repo,
      "GET",
      `/repos/${repoName(repo)}`,
    );
    return answer.default_branch ?? "main";
  }

  // ── Polling ────────────────────────────────────────────────────────────────

  /** A pull request the engine just changed is read again {@link REPOLL_AFTER_CHANGE_MS} later. */
  private changed(): void {
    if (this.stopped || this.repollTimer !== undefined) return;
    this.repollTimer = setTimeout(() => {
      this.repollTimer = undefined;
      this.pollNow().catch(this.onError);
    }, REPOLL_AFTER_CHANGE_MS);
  }

  private schedulePoll(ms: number): void {
    if (this.stopped) return;
    if (this.pollTimer !== undefined) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      this.pollNow()
        .catch(this.onError)
        .finally(() => this.schedulePoll(this.pollIntervalMs()));
    }, ms);
  }

  /** Polls now (one at a time); for tests, and after the engine changed a pull request. */
  pollNow(): Promise<void> {
    if (this.polling !== undefined) return this.polling;
    const polling = this.poll().finally(() => {
      if (this.polling === polling) this.polling = undefined;
    });
    this.polling = polling;
    return polling;
  }

  /**
   * The followed pull requests (§8.5): of tickets in a state other than
   * `done` and `cancelled`, and of those whose pull request the last poll
   * saw open.
   */
  followed(): Followed[] {
    const { store } = this.options;
    const result: Followed[] = [];
    for (const { project: slug, ticket: key, record } of store.prs.all()) {
      if (record.id === undefined || record.number === undefined) continue;
      const project = store.project(slug);
      const ticket = project && store.ticket(slug, key);
      if (!project || !ticket) continue;
      const repo = prRepo(project, store.global);
      if (repo === undefined || repoName(repo).toLowerCase() !== record.repo.toLowerCase())
        continue;
      const category = project.workflow.states.find((s) => s.id === ticket.status)?.category;
      const closedTicket = category === "done" || category === "cancelled";
      if (closedTicket && record.state !== "open") continue;
      if (record.state === "merged") continue;
      result.push({ project, ticket, record, repo });
    }
    return result;
  }

  private async poll(): Promise<void> {
    // Writes go before reads (§8.5): the pass under way ends first.
    await this.running?.catch(() => {});
    const byRepo = new Map<string, Followed[]>();
    for (const entry of this.followed()) {
      const name = repoName(entry.repo).toLowerCase();
      byRepo.set(name, [...(byRepo.get(name) ?? []), entry]);
    }
    for (const [, entries] of byRepo) {
      const repo = entries[0]?.repo as GitHubRepo;
      const status = this.repoStatus(repo);
      const now = this.now().getTime();
      if (this.waiting(repo)) continue;
      if (status.nextAt !== undefined && now < status.nextAt) continue;
      let answer: Awaited<ReturnType<GitHubPulls["poll"]>>;
      try {
        const pulls = new GitHubPulls(await this.app(), repo);
        answer = await pulls.poll(entries.map((e) => e.record.id as string));
      } catch (error) {
        status.failingSince ??= now;
        status.error = errorText(error);
        if (error instanceof GitHubError && error.waitUntil !== undefined) {
          status.waitUntil = error.waitUntil.getTime();
        }
        continue;
      }
      status.failingSince = undefined;
      status.error = undefined;
      status.waitUntil = undefined;
      status.nextAt = undefined;
      status.requests = 1;
      this.budget(repo, answer.rateLimit);
      const seen = answer.pulls.flatMap((pull) => {
        const entry = entries.find((e) => e.record.id === pull.id);
        return entry === undefined ? [] : [{ entry, pull }];
      });
      const polledAt = this.now();
      const open = seen.filter(({ pull }) => pull.state === "open");
      // Each is recorded before anything else is sent: what the engine does to
      // one while the poll goes on is newer than this answer, and stays.
      for (const { entry, pull } of open) await this.recordSeen(entry, pull, polledAt);
      // A merge or a close needs no checks and shows as news only once: its
      // ticket follows at once, before the others' reads can fail or stop.
      for (const { entry, pull } of seen) {
        if (pull.state === "open") continue;
        await this.recordSeen(entry, pull, polledAt);
        await this.seen(entry, pull, polledAt);
      }
      for (const { entry, pull } of open) await this.seen(entry, pull, polledAt);
    }
  }

  /**
   * What an answer says is left of the forge's budget (§8.5): used up,
   * nothing is sent until its reset; under 10 % of it, the rest is spread
   * evenly until then, over polls of as many requests as this one took.
   */
  private budget(repo: GitHubRepo, limit: RateLimit | undefined): void {
    if (limit === undefined) return;
    const status = this.repoStatus(repo);
    const now = this.now().getTime();
    const left = limit.resetAt.getTime() - now;
    if (limit.remaining <= 0) status.waitUntil = limit.resetAt.getTime();
    else if (limit.remaining < limit.limit / 10 && left > 0) {
      const share = (left * (status.requests ?? 1)) / limit.remaining;
      status.nextAt = now + Math.max(this.pollIntervalMs(), share);
    }
  }

  /**
   * The poll's answer about a pull request reaches its record. Its single
   * checks are read afterwards ({@link recordChecks}): until then the record
   * keeps the ones of the poll before with that one's `polled_at`, unless
   * the head moved.
   */
  private async recordSeen(entry: Followed, pull: PullRequest, now: Date): Promise<void> {
    const { project, ticket, record, repo } = entry;
    const merged = pull.state === "merged" && record.state !== "merged";
    const open = pull.state === "open";
    // A merge is recorded with the ticket's move still to follow, so a move
    // that fails is tried again rather than lost (step 0 of a pass).
    await this.options.store.prs.update(project.slug, ticket.key, (r) =>
      r === undefined
        ? r
        : {
            ...r,
            ...recordFields(repo, pull),
            mergeable: pull.mergeable,
            merge_state: pull.merge_state,
            checks: pull.checks ?? null,
            check_runs: open && r.polled_head === pull.head ? r.check_runs : undefined,
            polled_head: pull.head,
            // The time the engine saw it, when the forge gives none.
            merged_at: pull.state === "merged" ? (pull.merged_at ?? now.toISOString()) : null,
            closed_at: pull.state === "closed" ? (pull.closed_at ?? now.toISOString()) : null,
            ...(open ? {} : { merge_when_ready: false, polled_at: now.toISOString() }),
            ...(merged ? { move_pending: true } : {}),
          },
    );
  }

  /**
   * The single checks a poll read (`undefined`: it couldn't, and the ones of
   * an earlier poll would pass for this one's), unless the engine moved the
   * head meanwhile: they belong to the polled one.
   */
  private async recordChecks(
    slug: string,
    key: string,
    pull: PullRequest,
    checks: PullCheck[] | undefined,
    now: Date,
  ): Promise<void> {
    await this.options.store.prs.update(slug, key, (r) =>
      r === undefined || r.head !== pull.head
        ? r
        : { ...r, check_runs: checks?.map(checkRun), polled_at: now.toISOString() },
    );
  }

  /** What a poll saw of a pull request, once recorded, reaches its ticket. */
  private async seen(entry: Followed, pull: PullRequest, polledAt: Date): Promise<void> {
    const { store, runtime } = this.options;
    const now = this.now();
    const { project, ticket, record, repo } = entry;
    const slug = project.slug;
    const key = ticket.key;
    const merged = pull.state === "merged" && record.state !== "merged";
    const closed = pull.state === "closed" && record.state !== "closed";
    if (pull.state === "open") {
      try {
        await this.settleUpdate(slug, key, repo, pull);
      } catch (error) {
        // Whether the new head is the engine's own can't be told now: the next poll looks again.
        if (error instanceof GitHubError && error.waitUntil !== undefined) {
          this.repoStatus(repo).waitUntil = error.waitUntil.getTime();
        } else {
          this.onError(error);
        }
      }
    }
    const checks = pull.state === "open" ? await this.readChecks(repo, pull) : undefined;
    if (pull.state === "open") await this.recordChecks(slug, key, pull, checks, polledAt);
    // The person or the engine acted on it since the poll's answer, which says
    // nothing about what is there now: the next poll does.
    const present = store.prs.get(slug, key);
    if (pull.state !== "merged" && present?.state !== pull.state) return;
    if (
      pull.state === "open" &&
      (present?.head !== pull.head || store.ticket(slug, key)?.status !== ticket.status)
    ) {
      return;
    }
    const state = project.workflow.states.find((s) => s.id === ticket.status);
    const category = state?.category;
    const integrates = (state?.on_enter ?? []).some((e) => e.effect === "integrate");
    // `UNKNOWN`: GitHub is still working it out.
    const settled = pull.merge_state !== "BEHIND" && pull.merge_state !== "UNKNOWN";
    if ((pull.state !== "open" || settled || !integrates) && this.updateFailed(slug, key)) {
      // No longer needed: updated by hand, merged, or the ticket moved on.
      await this.succeeded(project, ticket, "update");
    }
    if (merged) {
      await this.step(project, ticket, "merged", repo, () =>
        this.settleMerge(project, key, pull.url),
      );
      return;
    }
    if (closed && !record.closed_by_board) {
      const after = await followIntegration(store, slug, key, now, runtime, this.onStarting);
      if (category !== "cancelled") {
        await raisePrNotice(
          store,
          "pr_closed",
          slug,
          key,
          after?.status ?? ticket.status,
          `its pull request was closed without merging: ${pull.url}`,
          now,
        );
      }
      return;
    }
    // Rework from the forge (§8.5).
    if (pull.state === "open" && (await this.followBlocked(entry, pull, checks, integrates)))
      return;
    // A repository that doesn't allow auto-merge: merge once it can (§8.5).
    const current = store.prs.get(slug, key);
    if (
      integrates &&
      current?.merge_when_ready &&
      pull.state === "open" &&
      pull.mergeable === "MERGEABLE" &&
      pull.merge_state === "CLEAN"
    ) {
      const ok = await this.step(project, ticket, "merge", repo, async () => {
        const pulls = new GitHubPulls(await this.app(), repo);
        await pulls.merge(pull, mergeMethod(project));
        await store.prs.update(slug, key, (r) =>
          r === undefined
            ? r
            : {
                ...r,
                state: "merged",
                merged_at: this.now().toISOString(),
                closed_at: null,
                merge_when_ready: false,
                move_pending: true,
              },
        );
      });
      if (ok) {
        await this.step(project, ticket, "merged", repo, () =>
          this.settleMerge(project, key, pull.url),
        );
      }
    }
  }

  /**
   * The checks at an open pull request's head (§8.5), for the views and the
   * fix requests, read anew at each poll: neither the head nor the rollup
   * says that a check finished beside a failed one, ran again or was added.
   * Nothing is sent while the forge asks for a wait, or once an earlier read
   * of the poll used the budget up; with little of it left, only failing
   * checks are read, which a fix request needs. `[]` without checks;
   * `undefined` when they can't be read now.
   */
  private async readChecks(repo: GitHubRepo, pull: PullRequest): Promise<PullCheck[] | undefined> {
    if (pull.checks == null) return [];
    if (this.waiting(repo)) return undefined;
    const status = this.repoStatus(repo);
    const low = status.nextAt !== undefined && this.now().getTime() < status.nextAt;
    if (low && checksRollup(pull.checks) !== "failing") return undefined;
    try {
      const pulls = new GitHubPulls(await this.app(), repo);
      const { head, checks, requests, rateLimit } = await pulls.checks(pull.id);
      status.requests = (status.requests ?? 1) + requests;
      this.budget(repo, rateLimit);
      // Another head, or no answer about the pull request.
      return head === pull.head ? checks : undefined;
    } catch (error) {
      if (error instanceof GitHubError && error.waitUntil !== undefined) {
        status.waitUntil = error.waitUntil.getTime();
      } else {
        this.onError(error);
      }
      return undefined;
    }
  }

  /**
   * Why the pull request can't merge as it is (§8.5): a conflict, or
   * required checks that failed at its head (`checks`, as
   * {@link readChecks} read them). `null` when neither; `undefined` when
   * its checks can't be read now.
   */
  private blockedBy(
    pull: PullRequest,
    checks: PullCheck[] | undefined,
  ): Blocked | null | undefined {
    if (pull.mergeable === "CONFLICTING") return { reason: "conflict", checks: [] };
    if (pull.checks !== "FAILURE" && pull.checks !== "ERROR") return null;
    if (checks === undefined) return undefined;
    const failing = checks.filter((c) => c.required && c.state === "failing");
    return failing.length > 0 ? { reason: "checks", checks: failing } : null;
  }

  /**
   * Follows a pull request that can't merge as it is (§8.5 "Rework from the
   * forge"): records why, and, for a ticket in a state that integrates,
   * takes a fix request or sends the ticket to the person once its fix runs
   * are used up; a pull request that waits for something the board can't
   * do raises a `pr_blocked` item, and one that is only behind its base is
   * updated on the forge. A `pr_blocked` item goes once the pull
   * request no longer can't merge for its reason. Returns whether the
   * ticket was handled (nothing else to do for it in this poll).
   */
  private async followBlocked(
    entry: Followed,
    pull: PullRequest,
    checks: PullCheck[] | undefined,
    integrates: boolean,
  ): Promise<boolean> {
    const { store } = this.options;
    const { project, ticket, repo } = entry;
    const slug = project.slug;
    const key = ticket.key;
    const blocked = this.blockedBy(pull, checks);
    if (blocked === undefined) {
      // Which checks fail isn't known now, but a conflict is gone.
      if (pull.mergeable === "MERGEABLE") {
        await store.prs.update(slug, key, (r) =>
          r?.blocked?.reason === "conflict" ? { ...r, blocked: null } : r,
        );
      }
      return false;
    }
    await store.prs.update(slug, key, (r) =>
      r === undefined
        ? r
        : {
            ...r,
            blocked:
              blocked === null
                ? null
                : {
                    reason: blocked.reason,
                    ...(blocked.reason === "checks"
                      ? { checks: blocked.checks.map((c) => c.name) }
                      : {}),
                    head: pull.head,
                  },
          },
    );
    if (blocked !== null) {
      if (!integrates) {
        await this.refreshExhausted(project, ticket, pull, blocked);
        return false;
      }
      await this.step(project, ticket, "fix", repo, () =>
        this.takeFix(project, key, repo, pull, blocked),
      );
      return true;
    }
    // Blocked for another reason: something the board can't do (§8.5).
    const waits =
      integrates &&
      pull.merge_state === "BLOCKED" &&
      (pull.checks == null || pull.checks === "SUCCESS");
    if (waits) {
      await raisePrNotice(
        store,
        "pr_blocked",
        slug,
        key,
        ticket.status,
        `its pull request waits for something the board can't do, such as an approval or another rule of ${pull.base ?? "the base branch"}: ${pull.url}`,
        this.now(),
      );
    } else {
      await dropPrNotice(store, "pr_blocked", slug, key);
    }
    // GitHub says `BEHIND` only where the rules ask for an up-to-date branch.
    if (integrates && pull.merge_state === "BEHIND") {
      const asked = store.prs.get(slug, key)?.update;
      // One whose outcome couldn't be told yet (the head is another): asking
      // again would overwrite it, and its head would be lost as the engine's own.
      const unsettled = asked != null && asked.from !== pull.head;
      const landing =
        asked != null && this.now().getTime() - Date.parse(asked.asked_at) < UPDATE_AGAIN_MS;
      if (!unsettled && !landing) {
        await this.step(project, ticket, "update", repo, () =>
          this.updateBranch(slug, ticket, repo, pull),
        );
      }
    }
    return false;
  }

  /**
   * Asks the forge to merge the base into a pull request that is only
   * behind it (§8.5), at the head the poll saw. The request is recorded
   * before it is sent, so an engine that stops in between still knows the
   * new head as its own.
   */
  private async updateBranch(
    slug: string,
    ticket: Ticket,
    repo: GitHubRepo,
    pull: PullRequest,
  ): Promise<void> {
    const { store } = this.options;
    const key = ticket.key;
    // The ticket left the state while the poll was under way.
    if (store.ticket(slug, key)?.status !== ticket.status) return;
    const pulls = new GitHubPulls(await this.app(), repo);
    const before = store.prs.get(slug, key)?.update ?? null;
    const update = {
      from: pull.head,
      ...(pull.base_sha !== undefined ? { base: pull.base_sha } : {}),
      asked_at: this.now().toISOString(),
    };
    await store.prs.update(slug, key, (r) => (r === undefined ? r : { ...r, update }));
    try {
      await pulls.updateBranch(pull.number, pull.head);
    } catch (error) {
      // Without a clear refusal (no answer, a 5xx) it may still land: the record stays.
      if (!(error instanceof GitHubError) || error.status < 400 || error.status >= 500) throw error;
      await store.prs.update(slug, key, (r) =>
        r?.update?.asked_at !== update.asked_at ? r : { ...r, update: before },
      );
      // The branch moved since the poll: the next one sees where it stands.
      if (error.status === 422 && (await pulls.get(pull.number)).head !== pull.head) return;
      throw error;
    }
    this.changed();
  }

  /**
   * A fix request from the pull request (§8.5): auto-merge off, the request
   * stored as `reviews/<KEY>/fix-<n>.json`, and the ticket moved back to
   * its `active` state (`pr_fix_needed`). With `max_fix_runs` fix requests
   * made since the person's latest decision, none is made: the ticket goes
   * to human review (`pr_fix_exhausted`) with a `pr_blocked` item. A fix
   * request already made since the ticket entered its state (its move
   * failed) isn't made again: the move is tried again.
   */
  private async takeFix(
    project: Project,
    key: string,
    repo: GitHubRepo,
    pull: PullRequest,
    blocked: Blocked,
  ): Promise<void> {
    const { store, runtime } = this.options;
    const slug = project.slug;
    const now = this.now();
    const fixes = store.fixRequests(slug);
    const entered = store.enteredAt(slug, key);
    const decision = latestDecision(store.decisions(slug), key);
    const latest = pendingFix(
      key,
      latestReview(store.reviews(slug), key),
      decision,
      latestFixRequest(fixes, key),
    );
    const made =
      latest !== undefined &&
      (entered === undefined || !(Date.parse(latest.at) < Date.parse(entered)));
    const base = pull.base ?? project.base_branch ?? "main";
    if (!made) {
      const max = maxFixRuns(project);
      const exhausted = fixesSinceDecision(fixes, key, decision) >= max;
      const guard = exhausted ? "pr_fix_exhausted" : "pr_fix_needed";
      const status = store.ticket(slug, key)?.status ?? "";
      const way = fixWay(project, status, guard);
      if (way !== null) {
        // The workflow has no way out for it: nothing is stored and
        // auto-merge stays as it is; the person is asked (§8.5).
        await raisePrNotice(store, "pr_blocked", slug, key, status, `${way}: ${pull.url}`, now);
        return;
      }
      // The person is asked either way: no merge before they are (§8.5).
      await this.autoMergeOff(slug, key, repo, pull);
      if (exhausted) {
        const after = await followIntegration(store, slug, key, now, runtime, this.onStarting);
        await raisePrNotice(
          store,
          "pr_blocked",
          slug,
          key,
          (after ?? store.ticket(slug, key))?.status ?? "",
          exhaustedText(blocked, base, max, pull.url),
          now,
        );
        return;
      }
      const pulls = new GitHubPulls(await this.app(), repo);
      // A fix run takes it up: an earlier item's reason is being dealt with.
      await dropPrNotice(store, "pr_blocked", slug, key);
      const checks: FixCheck[] = [];
      for (const check of blocked.checks) {
        const log = check.job !== undefined ? await pulls.jobLog(check.job) : undefined;
        checks.push({
          name: check.name,
          conclusion: check.conclusion,
          ...(check.url !== undefined ? { url: check.url } : {}),
          ...(check.output !== undefined ? { output: check.output } : {}),
          ...(log !== undefined && log !== "" ? { log } : {}),
        });
      }
      await store.addFixRequest(
        slug,
        key,
        (number) => ({
          ticket: key,
          number,
          reason: blocked.reason,
          pr: pull.url,
          head: `${branchOf(key)}@${pull.head}`,
          base: pull.base_sha ? `${base}@${pull.base_sha}` : base,
          checks,
          at: now.toISOString(),
        }),
        "system",
      );
      this.changed();
    }
    const after = await followIntegration(store, slug, key, now, runtime, this.onStarting);
    const state = project.workflow.states.find((s) => s.id === after?.status);
    if (state !== undefined && (state.on_enter ?? []).some((e) => e.effect === "integrate")) {
      // The workflow has no way out for it: the move is the person's (§8.5).
      throw new Error(
        `${key} can't leave ${state.name} for its fix: the workflow has no system transition with pr_fix_needed from it`,
      );
    }
  }

  /** Turns the pull request's auto-merge off, and the board's merge once ready. */
  private async autoMergeOff(
    slug: string,
    key: string,
    repo: GitHubRepo,
    pull: PullRequest,
  ): Promise<void> {
    const { store } = this.options;
    const record = store.prs.get(slug, key);
    if (pull.auto_merge || record?.auto_merge) {
      await new GitHubPulls(await this.app(), repo).disableAutoMerge(pull.id);
    }
    if (record?.auto_merge || record?.merge_when_ready) {
      await store.prs.update(slug, key, (r) =>
        r === undefined ? r : { ...r, auto_merge: false, merge_when_ready: false },
      );
    }
  }

  /**
   * Keeps the `pr_blocked` item of a ticket whose fix runs are used up in
   * step with why its pull request can't merge now (§11): failing checks
   * that become a conflict, say.
   */
  private async refreshExhausted(
    project: Project,
    ticket: Ticket,
    pull: PullRequest,
    blocked: Blocked,
  ): Promise<void> {
    const { store } = this.options;
    const slug = project.slug;
    const key = ticket.key;
    const has = (store.inbox().notices ?? []).some(
      (n) => n.kind === "pr_blocked" && n.project === slug && n.ticket === key,
    );
    if (!has) return;
    const decision = latestDecision(store.decisions(slug), key);
    const max = maxFixRuns(project);
    if (fixesSinceDecision(store.fixRequests(slug), key, decision) < max) return;
    const base = pull.base ?? project.base_branch ?? "main";
    await raisePrNotice(
      store,
      "pr_blocked",
      slug,
      key,
      ticket.status,
      exhaustedText(blocked, base, max, pull.url),
      this.now(),
    );
  }

  /**
   * The ticket follows its merged pull request (§8.5): `merging → done` or
   * `* → done`, ending its runs still under way. A ticket that can't follow
   * it gets a `pr_merged` item instead: a cancelled one, which has no way
   * out, and one that entered its state after the merge (a Request changes
   * taken before the poll saw it). The record's `move_pending` is cleared
   * only then; a move that fails (a store error) throws, and the step is
   * tried again.
   */
  private async settleMerge(project: Project, key: string, url: string): Promise<void> {
    const { store, runtime } = this.options;
    const slug = project.slug;
    const now = this.now();
    const after = await followIntegration(store, slug, key, now, runtime, this.onStarting);
    if (after !== undefined) {
      const state = project.workflow.states.find((s) => s.id === after.status);
      if (state?.category === "cancelled") {
        // Its work is in the base; undoing it is the person's call (§8.5).
        await dropPrNotice(store, "pr_failed", slug, key);
        this.failing.delete(`${slug}/${key}`);
        await raisePrNotice(
          store,
          "pr_merged",
          slug,
          key,
          after.status,
          `the pull request of the cancelled ticket was merged: ${url}`,
          now,
        );
      } else if (state?.category !== "done") {
        await raisePrNotice(
          store,
          "pr_merged",
          slug,
          key,
          after.status,
          `its pull request was merged before the ticket entered ${state?.name ?? after.status}, so the ticket stays there: its work is in the base (${url})`,
          now,
        );
      }
    }
    await store.prs.update(slug, key, (r) =>
      r === undefined || !r.move_pending ? r : { ...r, move_pending: false },
    );
  }

  /** Forges that wait (rate limit) or whose polls have failed for 10 minutes, for `/v1/health`. */
  problems(): ForgeWait[] {
    const now = this.now().getTime();
    const problems: ForgeWait[] = [];
    for (const [name, status] of this.repos) {
      if (status.waitUntil !== undefined && now < status.waitUntil) {
        problems.push({
          forge: "github",
          message: `GitHub's rate limit: ${name} waits until ${new Date(status.waitUntil).toISOString()}`,
        });
      } else if (
        status.failingSince !== undefined &&
        now - status.failingSince >= POLL_FAILING_MS
      ) {
        problems.push({
          forge: "github",
          message: `reading ${name}'s pull requests has failed since ${new Date(status.failingSince).toISOString()}: ${status.error ?? "unknown error"}`,
        });
      }
    }
    return problems;
  }
}
