/** Review results (§5.4, §8.2), stored as `reviews/<KEY>/round-<n>.json`. */
import { z } from "zod";
import {
  DateTimeSchema,
  IdSchema,
  NonBlankStringSchema,
  RiskSchema,
  TicketKeySchema,
} from "./common.ts";
import { SEVERITIES } from "./values.ts";

export const VERDICTS = ["pass", "reject"] as const;
export const VerdictSchema = z.enum(VERDICTS);
export type Verdict = z.infer<typeof VerdictSchema>;

export { SEVERITIES };
export const SeveritySchema = z.enum(SEVERITIES);
export type Severity = z.infer<typeof SeveritySchema>;

/** Findings of these severities make a `pass` invalid (§8.2). */
export const BLOCKING_SEVERITIES: readonly Severity[] = ["blocker", "major"];

export const CriterionResultSchema = z.looseObject({
  text: NonBlankStringSchema,
  met: z.boolean(),
  evidence: z.string().optional(),
});
export type CriterionResult = z.infer<typeof CriterionResultSchema>;

export const FindingSchema = z.looseObject({
  severity: SeveritySchema,
  file: z.string().min(1).optional(),
  line: z.int().positive().optional(),
  title: NonBlankStringSchema,
  detail: z.string().optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

const submissionShape = {
  verdict: VerdictSchema,
  risk: RiskSchema,
  criteria: z.array(CriterionResultSchema),
  findings: z.array(FindingSchema),
};

/** What the reviewer submits with `board review submit` (§8.2). */
export const ReviewSubmissionSchema = z.looseObject({
  ticket: TicketKeySchema.optional(),
  ...submissionShape,
});
export type ReviewSubmission = z.infer<typeof ReviewSubmissionSchema>;

/** A stored review round: the submission completed by the engine (§5.4). */
export const ReviewSchema = z.looseObject({
  ticket: TicketKeySchema,
  round: z.int().positive(),
  run: z.string().min(1),
  profile: IdSchema,
  /** `<branch>@<commit>`, such as `main@3f2c1a0`. */
  base: z.string().min(1),
  head: z.string().min(1),
  ...submissionShape,
  submitted: DateTimeSchema,
  /** Set when the engine turned a `pass` into a `reject` (§8.2). */
  verdict_note: z.string().optional(),
});
export type Review = z.infer<typeof ReviewSchema>;

/**
 * Reasons a `pass` is invalid: a blocker or major finding, or an unmet
 * criterion (§8.2). The engine turns such a pass into a `reject`.
 */
export function passViolations(review: Pick<ReviewSubmission, "criteria" | "findings">): string[] {
  const reasons: string[] = [];
  for (const f of review.findings) {
    if (BLOCKING_SEVERITIES.includes(f.severity)) reasons.push(`${f.severity} finding: ${f.title}`);
  }
  for (const c of review.criteria) {
    if (!c.met) reasons.push(`criterion not met: ${c.text}`);
  }
  return reasons;
}

/** Applies the rule of §8.2: an invalid `pass` becomes a `reject`, with a note why. */
export function enforceVerdict<T extends ReviewSubmission>(
  review: T,
): Omit<T, "verdict"> & { verdict: Verdict; verdict_note?: string | undefined } {
  if (review.verdict !== "pass") return review;
  const reasons = passViolations(review);
  if (reasons.length === 0) return review;
  return {
    ...review,
    verdict: "reject",
    verdict_note: `pass turned into reject: ${reasons.join("; ")}`,
  };
}

/**
 * A review round as `GET /v1/tickets/:key` lists it (§13.3): with `url`,
 * its review on the ticket's pull request, once it was posted there (§8.5).
 */
export type ListedReview = Review & { url?: string };

// ── Human decisions (§8.4) ────────────────────────────────────────────────────

/** What the person decides in human review (§8.4, §13.3 `POST /v1/tickets/:key/decision`). */
export const DECISIONS = ["approve", "changes", "cancel"] as const;
export const DecisionKindSchema = z.enum(DECISIONS);
export type DecisionKind = z.infer<typeof DecisionKindSchema>;

/** The body of `POST /v1/tickets/:key/decision`; "changes" needs a comment (§8.4). */
export const DecisionRequestSchema = z
  .strictObject({
    decision: DecisionKindSchema,
    comment: z.string().optional(),
  })
  .superRefine((request, ctx) => {
    if (request.decision === "changes" && !request.comment?.trim()) {
      ctx.addIssue({
        code: "custom",
        message: "Request changes takes a comment: what to change",
        path: ["comment"],
      });
    }
  });
export type DecisionRequest = z.infer<typeof DecisionRequestSchema>;

/**
 * A stored human decision (§5.4, §8.4), `reviews/<KEY>/decision-<n>.json`:
 * what the person decided, with their comment, on which review round (`null`
 * without one), and the move it made.
 */
export const DecisionSchema = z.looseObject({
  ticket: TicketKeySchema,
  /** The `<n>` of its file: one after the ticket's highest. */
  number: z.int().positive(),
  decision: DecisionKindSchema,
  comment: z.string().optional(),
  round: z.int().positive().nullable(),
  from: IdSchema,
  to: IdSchema,
  at: DateTimeSchema,
});
export type Decision = z.infer<typeof DecisionSchema>;

/** Why the forge asks for a fix (§8.5): failing required checks, or a conflict with the base. */
export const FIX_REASONS = ["checks", "conflict"] as const;
export const FixReasonSchema = z.enum(FIX_REASONS);
export type FixReason = z.infer<typeof FixReasonSchema>;

/** A failing required check named in a fix request (§5.4, §8.5). */
export const FixCheckSchema = z.looseObject({
  name: NonBlankStringSchema,
  /** How it ended: `failure`, `timed_out`, `cancelled`, … (lower case). */
  conclusion: z.string().min(1),
  url: z.string().optional(),
  /** Its output: title, summary and text. */
  output: z.string().optional(),
  /** The last 200 lines of its job's log (a GitHub Actions job, with `actions: read`). */
  log: z.string().optional(),
});
export type FixCheck = z.infer<typeof FixCheckSchema>;

/**
 * A fix request the engine took from the ticket's pull request (§5.4, §8.5),
 * `reviews/<KEY>/fix-<n>.json`: failing required checks (`checks`) or a
 * conflict (`conflict`, `checks` empty: the run rebases onto `base`).
 */
export const FixRequestSchema = z.looseObject({
  ticket: TicketKeySchema,
  /** The `<n>` of its file: one after the ticket's highest. */
  number: z.int().positive(),
  reason: FixReasonSchema,
  /** The pull request's address. */
  pr: z.string().min(1),
  /** `board/<KEY>@<commit>`: the pull request's head it was taken at. */
  head: z.string().min(1),
  /** `<base_branch>@<commit>`, or the base branch alone when its commit isn't known. */
  base: z.string().min(1),
  checks: z.array(FixCheckSchema),
  at: DateTimeSchema,
});
export type FixRequest = z.infer<typeof FixRequestSchema>;
