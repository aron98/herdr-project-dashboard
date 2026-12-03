/**
 * Review runs (§8.2) as pure rules: which tickets need one, with which
 * profile, and the round a submitted review becomes.
 */
import {
  type CriterionResult,
  enforceVerdict,
  type Review,
  type ReviewSubmission,
  ReviewSubmissionSchema,
} from "../model/review.ts";
import type { Run } from "../model/run.ts";
import type { Ticket } from "../model/ticket.ts";
import type { Workflow } from "../model/workflow.ts";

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
 */
export function reviewNeeded(
  ticket: Pick<Ticket, "key" | "status">,
  workflow: Pick<Workflow, "states">,
  runs: readonly Pick<Run, "kind" | "ticket" | "started_at">[],
  since: string,
): { profile: string } | undefined {
  const profile = reviewProfile(workflow, ticket.status);
  if (profile === undefined) return undefined;
  const from = Date.parse(since);
  const started = runs.some(
    (r) => r.kind === "review" && r.ticket === ticket.key && !(Date.parse(r.started_at) < from),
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

/** A criterion's text as compared (§8.2): case and runs of white space don't matter. */
function criterionKey(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * The ticket's acceptance criteria (their texts, `expected`) that the
 * submitted `criteria` don't name (§8.2): each needs an entry with the same
 * text, apart from case and white space.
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

/**
 * Whether `ticket` needs a rework run now (§8.3): it is in an `active` state,
 * isn't `agent: never`, its latest review (`latest`) is a `reject` with
 * rounds left (`maxRounds`), and none of its implementation runs started
 * since that review was submitted, so each rejected round gets one rework
 * run. One that fails or stops isn't started again by itself (§7.8).
 */
export function reworkNeeded(
  ticket: Pick<Ticket, "key" | "status"> & Partial<Pick<Ticket, "agent">>,
  workflow: Pick<Workflow, "states">,
  runs: readonly Pick<Run, "kind" | "ticket" | "started_at">[],
  latest: Pick<Review, "ticket" | "round" | "verdict" | "submitted"> | null | undefined,
  maxRounds: number,
): boolean {
  if (workflow.states.find((s) => s.id === ticket.status)?.category !== "active") return false;
  if (ticket.agent === "never") return false;
  if (!latest || latest.ticket !== ticket.key || latest.verdict !== "reject") return false;
  if (latest.round >= maxRounds) return false;
  const since = Date.parse(latest.submitted);
  return !runs.some(
    (r) => r.kind === "implement" && r.ticket === ticket.key && !(Date.parse(r.started_at) < since),
  );
}
