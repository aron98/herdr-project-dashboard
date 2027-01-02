/**
 * Review runs (§8.2) as pure rules: which tickets need one, with which
 * profile, and the round a submitted review becomes.
 */
import { normaliseTitle } from "../discovery/index.ts";
import {
  type CriterionResult,
  type Decision,
  type DecisionKind,
  enforceVerdict,
  type FixRequest,
  type Review,
  type ReviewSubmission,
  ReviewSubmissionSchema,
} from "../model/review.ts";
import type { Run } from "../model/run.ts";
import type { Ticket } from "../model/ticket.ts";
import type { State, StateCategory, Workflow } from "../model/workflow.ts";
import {
  canTransition,
  type TransitionContext,
  type TransitionProblem,
  type TransitionTicket,
} from "../workflow/transitions.ts";
import { agentsGoOn } from "./going-on.ts";

/** The profile of the `review` effect of a state (§6.3); `undefined` when it has none. */
export function reviewProfile(
  workflow: Pick<Workflow, "states">,
  state: string,
): string | undefined {
  const effect = workflow.states
    .find((s) => s.id === state)
    ?.on_enter?.find((e) => e.effect === "review");
  return effect?.profile;
}

/**
 * Whether `ticket` needs a review run now (§8.2), and with which profile: its
 * state has a `review` effect, and none of its review runs started since it
 * entered that state (`since`), so each entry gets one run. A run that
 * failed or stopped isn't started again by itself; the inbox shows it (§7.8).
 * One dropped doesn't count: a pause ended it before its review (§7.1).
 */
export function reviewNeeded(
  ticket: Pick<Ticket, "key" | "status">,
  workflow: Pick<Workflow, "states">,
  runs: readonly (Pick<Run, "kind" | "ticket" | "started_at"> & Partial<Pick<Run, "dropped">>)[],
  since: string,
): { profile: string } | undefined {
  const profile = reviewProfile(workflow, ticket.status);
  if (profile === undefined) return undefined;
  const from = Date.parse(since);
  const started = runs.some(
    (r) =>
      r.kind === "review" &&
      r.ticket === ticket.key &&
      !r.dropped &&
      !(Date.parse(r.started_at) < from),
  );
  return started ? undefined : { profile };
}

/** The round the ticket's next review is (§5.4): one after its latest, 1 for the first. */
export function nextReviewRound(
  reviews: readonly Pick<Review, "ticket" | "round">[],
  key: string,
): number {
  return reviews.reduce((max, r) => (r.ticket === key && r.round > max ? r.round : max), 0) + 1;
}

/** What the engine adds to a submitted review (§5.4). */
export interface ReviewRecord {
  ticket: string;
  round: number;
  run: string;
  profile: string;
  base: string;
  head: string;
  submitted: string;
}

/** A field of a submitted review that is wrong, as the API reports it. */
export interface ReviewProblem {
  field?: string;
  message: string;
}

export type ReviewCheck =
  | { ok: true; submission: ReviewSubmission }
  | { ok: false; problems: ReviewProblem[] };

/**
 * A criterion's text as compared (§8.2): a Markdown link or image counts as
 * its text, then the text is normalised as a discovered title is (D70):
 * Unicode compatibility forms folded, lower case, every run of characters
 * that aren't letters or digits one space. So case, white space, Markdown
 * emphasis and code marks, and punctuation don't matter.
 */
export function criterionKey(text: string): string {
  return normaliseTitle(text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1"));
}

/**
 * The ticket's acceptance criteria (their texts, `expected`) that the
 * submitted `criteria` don't name (§8.2): each needs an entry with the same
 * text, apart from case, white space, Markdown marks and punctuation
 * ({@link criterionKey}).
 */
export function missingCriteria(
  expected: readonly string[],
  criteria: readonly Pick<CriterionResult, "text">[],
): string[] {
  const named = new Set(criteria.map((c) => criterionKey(c.text)));
  return expected.filter((text) => !named.has(criterionKey(text)));
}

/**
 * Checks what a reviewer submitted against the schema of §5.4: `verdict`
 * `pass` or `reject`, `risk` `low`, `med` or `high`, the criteria and the
 * findings with their severities. A `ticket` in it must be `key`. The
 * criteria must have an entry for each of the ticket's acceptance criteria
 * (`expected`, their texts; §8.2).
 */
export function checkReviewSubmission(
  body: unknown,
  key: string,
  expected: readonly string[] = [],
): ReviewCheck {
  const parsed = ReviewSubmissionSchema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      problems: parsed.error.issues.map((issue) => ({
        ...(issue.path.length > 0 ? { field: issue.path.map(String).join(".") } : {}),
        message: issue.message,
      })),
    };
  }
  if (parsed.data.ticket !== undefined && parsed.data.ticket !== key) {
    return {
      ok: false,
      problems: [
        { field: "ticket", message: `the review is of ${parsed.data.ticket}, not ${key}` },
      ],
    };
  }
  const missing = missingCriteria(expected, parsed.data.criteria);
  if (missing.length > 0) {
    return {
      ok: false,
      problems: missing.map((text) => ({
        field: "criteria",
        message: `no entry for the acceptance criterion: ${text}`,
      })),
    };
  }
  return { ok: true, submission: parsed.data };
}

/**
 * The stored review (§5.4, §8.2): the reviewer's verdict, risk, criteria and
 * findings, completed by the engine. Fields the engine sets can't come from
 * the reviewer, and other top-level fields are left out. A `pass` with a
 * `blocker` or `major` finding or an unmet criterion becomes a `reject`,
 * with the reasons in `verdict_note`.
 */
export function completeReview(submission: ReviewSubmission, record: ReviewRecord): Review {
  const { verdict, risk, criteria, findings } = submission;
  const enforced = enforceVerdict({ verdict, risk, criteria, findings });
  return {
    ticket: record.ticket,
    round: record.round,
    run: record.run,
    profile: record.profile,
    base: record.base,
    head: record.head,
    verdict: enforced.verdict,
    ...(enforced.verdict_note !== undefined ? { verdict_note: enforced.verdict_note } : {}),
    risk: enforced.risk,
    criteria: enforced.criteria,
    findings: enforced.findings,
    submitted: record.submitted,
  };
}

/** A ticket's latest review round of `reviews` (any tickets), if it has one. */
export function latestReview<T extends Pick<Review, "ticket" | "round">>(
  reviews: readonly T[],
  key: string,
): T | undefined {
  return reviews.reduce<T | undefined>(
    (best, r) => (r.ticket === key && (best === undefined || r.round > best.round) ? r : best),
    undefined,
  );
}

/** A ticket's latest human decision of `decisions` (any tickets), if it has one. */
export function latestDecision<T extends Pick<Decision, "ticket" | "number">>(
  decisions: readonly T[],
  key: string,
): T | undefined {
  return decisions.reduce<T | undefined>(
    (best, d) => (d.ticket === key && (best === undefined || d.number > best.number) ? d : best),
    undefined,
  );
}

/** A ticket's latest fix request of `fixes` (any tickets), if it has one (§8.5). */
export function latestFixRequest<T extends Pick<FixRequest, "ticket" | "number">>(
  fixes: readonly T[],
  key: string,
): T | undefined {
  return fixes.reduce<T | undefined>(
    (best, f) => (f.ticket === key && (best === undefined || f.number > best.number) ? f : best),
    undefined,
  );
}

/**
 * The ticket's fix request (§8.5) that its next implementation run works on
 * (`{{pr.fix}}`, §12.3): its latest one (`fix`), while it is newer than its
 * latest review and its latest decision. `undefined` otherwise.
 */
export function pendingFix<T extends Pick<FixRequest, "ticket" | "at">>(
  key: string,
  review: Pick<Review, "ticket" | "submitted"> | null | undefined,
  decision: Pick<Decision, "ticket" | "at"> | null | undefined,
  fix: T | null | undefined,
): T | undefined {
  if (!fix || fix.ticket !== key) return undefined;
  const at = Date.parse(fix.at);
  if (review && review.ticket === key && !(Date.parse(review.submitted) < at)) return undefined;
  if (decision && decision.ticket === key && !(Date.parse(decision.at) < at)) return undefined;
  return fix;
}

/**
 * How many of the ticket's fix requests (`fixes`, any tickets) came after
 * the person's latest decision (`decision`), or since the start without one:
 * what `[integrate] max_fix_runs` limits (§8.5).
 */
export function fixesSinceDecision(
  fixes: readonly Pick<FixRequest, "ticket" | "at">[],
  key: string,
  decision: Pick<Decision, "ticket" | "at"> | null | undefined,
): number {
  const since = decision && decision.ticket === key ? Date.parse(decision.at) : undefined;
  return fixes.filter((f) => f.ticket === key && (since === undefined || Date.parse(f.at) > since))
    .length;
}

type TriggerReview = Pick<Review, "ticket" | "round" | "verdict" | "submitted">;
type TriggerFix = Pick<FixRequest, "ticket" | "at">;
type TriggerDecision = Pick<Decision, "ticket" | "decision" | "at"> &
  Partial<Pick<Decision, "comment">>;

/**
 * The person's comment from "Request changes" (§8.4) that the ticket's next
 * implementation run works on: its latest decision (`decision`) is
 * `changes`, no review came after it, and none of the ticket's
 * implementation runs (of `runs`) submitted after it, so once a run has
 * answered the comment, later runs don't quote it again. `undefined`
 * otherwise.
 */
export function requestedChanges(
  key: string,
  review: Pick<Review, "ticket" | "submitted"> | null | undefined,
  decision: TriggerDecision | null | undefined,
  runs: readonly Pick<Run, "kind" | "ticket" | "submitted_at">[] = [],
): string | undefined {
  if (!decision || decision.ticket !== key || decision.decision !== "changes") return undefined;
  const at = Date.parse(decision.at);
  if (review && review.ticket === key && Date.parse(review.submitted) > at) {
    return undefined;
  }
  const answered = runs.some(
    (r) =>
      r.kind === "implement" &&
      r.ticket === key &&
      r.submitted_at !== undefined &&
      Date.parse(r.submitted_at) > at,
  );
  if (answered) return undefined;
  return decision.comment ?? "";
}

/**
 * What a rework run (§8.3, §8.4, §8.5) would answer, and since when: the
 * pull request's fix request (`fix`) when it is newer than the latest
 * review and decision; else the person's "Request changes" (`comment`) when
 * it is newer than the latest review; else a rejected review with rounds
 * left (`maxRounds`). `undefined` when none asks for one.
 */
export function reworkReason(
  key: string,
  review: TriggerReview | null | undefined,
  maxRounds: number,
  decision?: TriggerDecision | null,
  fix?: TriggerFix | null,
): { since: string; comment?: string; fix?: true } | undefined {
  const pending = pendingFix(key, review, decision, fix);
  if (pending) return { since: pending.at, fix: true };
  const comment = requestedChanges(key, review, decision);
  if (comment !== undefined && decision) return { since: decision.at, comment };
  if (!review || review.ticket !== key || review.verdict !== "reject") return undefined;
  if (review.round >= maxRounds) return undefined;
  return { since: review.submitted };
}

/**
 * Whether `ticket` needs a rework run now (§8.3, §8.4, §8.5): it is in an
 * `active` state, isn't `agent: never`, and either its pull request asked
 * for a fix (its latest fix request, `fix`, is newer than its latest review
 * and decision), or the person requested changes (its latest decision,
 * `decision`, is `changes` and newer than its latest review), or its latest
 * review (`latest`) is a `reject` with rounds left (`maxRounds`); and none
 * of its implementation runs started since then, so each rejected round,
 * each request and each fix request gets one rework run. One that fails
 * or stops isn't started again by itself (§7.8). One the engine dropped
 * during its start (`dropped`, §7.6) doesn't count, and neither do the runs
 * before it: it was to do their work again, as the person's restart of the
 * round's stopped run is (§7.8). A dropped hand-off replaces nothing: the run
 * it came from waits for another one (§7.11). Nor does the dropped run after
 * one that ended to ask for permission sets: that one's request still stands,
 * or the person refused or cancelled it (§7.12). Nor one after a run that
 * the person cancelled, or that stopped at a usage limit: that one's hand-off
 * is due instead, unless it was refused (§7.11).
 */
export function reworkNeeded(
  ticket: Pick<Ticket, "key" | "status"> & Partial<Pick<Ticket, "agent">>,
  workflow: Pick<Workflow, "states">,
  runs: readonly (Pick<Run, "kind" | "ticket" | "started_at"> &
    Partial<
      Pick<
        Run,
        | "state"
        | "dropped"
        | "handed_off_from"
        | "elevation_requested"
        | "limit"
        | "handoff_refused"
      >
    >)[],
  latest: TriggerReview | null | undefined,
  maxRounds: number,
  decision?: TriggerDecision | null,
  fix?: TriggerFix | null,
): boolean {
  const reason = reworkReason(ticket.key, latest, maxRounds, decision, fix);
  if (!reason) return false;
  const own = runs.filter((r) => r.kind === "implement" && r.ticket === ticket.key);
  const last = own
    .filter((r) => !r.dropped && !(Date.parse(r.started_at) < Date.parse(reason.since)))
    .sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at))
    .at(-1);
  const category = workflow.states.find((s) => s.id === ticket.status)?.category;
  if (!agentsGoOn(ticket, category, last)) return false;
  if (last?.elevation_requested !== undefined) return false;
  if (last?.state === "stopped" && last.limit && last.handoff_refused === undefined) return false;
  const since = Math.max(
    Date.parse(reason.since),
    ...own
      .filter((r) => r.dropped && r.handed_off_from === undefined)
      .map((r) => Date.parse(r.started_at)),
  );
  return !own.some((r) => !r.dropped && !(Date.parse(r.started_at) < since));
}

/** The state category each decision moves a ticket to (§8.4). */
export const DECISION_CATEGORIES: Readonly<Record<DecisionKind, StateCategory>> = {
  approve: "done",
  changes: "active",
  cancel: "cancelled",
};

export type DecisionMove =
  | { allowed: true; to: string }
  | { allowed: false; reasons: TransitionProblem[] };

/**
 * Where a human decision moves `ticket` (§8.4): the first state, in workflow
 * order, that the person may move it to now. For Approve, a state with the
 * `integrate` effect, else one of the `done` category; for the others, one of
 * the decision's category ({@link DECISION_CATEGORIES}). Without one, the
 * reasons of every such state; `no_transition` when the workflow has no
 * state of that category.
 */
export function decisionMove(
  ticket: TransitionTicket,
  decision: DecisionKind,
  context: TransitionContext,
): DecisionMove {
  const category = DECISION_CATEGORIES[decision];
  const integrates = (s: State) => (s.on_enter ?? []).some((e) => e.effect === "integrate");
  const others = context.workflow.states.filter((s) => s.id !== ticket.status);
  const targets =
    decision === "approve"
      ? [
          ...others.filter(integrates),
          ...others.filter((s) => s.category === category && !integrates(s)),
        ]
      : others.filter((s) => s.category === category);
  const reasons: TransitionProblem[] = [];
  for (const state of targets) {
    const check = canTransition(ticket, state.id, { type: "human" }, context);
    if (check.allowed) return { allowed: true, to: state.id };
    reasons.push(...check.reasons);
  }
  if (reasons.length === 0) {
    reasons.push({
      code: "no_transition",
      message: `the workflow has no ${category} state to move ${ticket.key} to`,
    });
  }
  return { allowed: false, reasons };
}
