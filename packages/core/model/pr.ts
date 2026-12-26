/**
 * A ticket's pull request as the engine last saw it (`runtime/prs.json`,
 * §5.1, §8.5).
 */
import { z } from "zod";
import type { Workflow } from "./workflow.ts";

/** The forges a ticket's pull request can be on (§8.6). */
export const PR_FORGES = ["github", "bitbucket"] as const;
export type PrForge = (typeof PR_FORGES)[number];

/** The state of a pull request. */
export const PR_STATES = ["open", "closed", "merged"] as const;
export type PrState = (typeof PR_STATES)[number];

/**
 * A ticket's pull request. Its number, address, id and state are there once
 * it is open: a push that landed before the pull request opened has a
 * record without them.
 */
export const PrRecordSchema = z.looseObject({
  /** The forge it is on; GitHub when left out. */
  forge: z.enum(PR_FORGES).optional(),
  /** `owner/name` of the repository (on Bitbucket, the project's key and the repository's slug). */
  repo: z.string().min(1),
  number: z.int().positive().optional(),
  url: z.string().min(1).optional(),
  /** The forge's id of the pull request (GitHub's GraphQL node id). */
  id: z.string().min(1).optional(),
  state: z.enum(PR_STATES).optional(),
  draft: z.boolean().optional(),
  /** When the engine saw it merged, or closed without merging. */
  merged_at: z.string().nullable().optional(),
  closed_at: z.string().nullable().optional(),
  /** The commit the engine pushed last, and the run it was the submission of. */
  pushed: z.string().optional(),
  pushed_run: z.string().optional(),
  /** The head that push replaced (`""`: none): a forge may still show it for a moment. */
  replaced: z.string().optional(),
  /** The run whose submission the title and body were written for last. */
  opened_run: z.string().optional(),
  /** A run whose push was refused (commits the board didn't push): not tried again (§8.5). */
  refused_run: z.string().optional(),
  /** The highest review round posted on it. */
  reviews_posted: z.int().nonnegative(),
  /**
   * Where each posted round's review is on the forge, by round: a round
   * posted on a pull request since replaced by a new one keeps its address.
   */
  review_urls: z.record(z.string(), z.string().min(1)).optional(),
  /** The highest decision number posted on it. */
  decisions_posted: z.int().nonnegative(),
  /** An approval posted by the integration, for the Approve decision that follows it. */
  approval_posted: z.boolean().optional(),
  /** Whether auto-merge is on, as the engine turned it on or the last poll saw it. */
  auto_merge: z.boolean().optional(),
  /** Merge once the forge reports it mergeable: the repository doesn't allow auto-merge (§8.5). */
  merge_when_ready: z.boolean().optional(),
  /**
   * Merged, and the ticket hasn't yet taken the move that follows (§8.5):
   * set when the engine sees the merge, cleared once the ticket has moved or
   * can't (a `pr_merged` item says so); while set, the move is tried again.
   */
  move_pending: z.boolean().optional(),
  /** Whether the board closed it (Cancel, a ticket moved to a cancelled state). */
  closed_by_board: z.boolean().optional(),
  /** The pull request's head commit, mergeability and merge state, as the last poll saw them. */
  head: z.string().optional(),
  mergeable: z.string().optional(),
  merge_state: z.string().optional(),
  /** The rollup of its checks at its head (`SUCCESS`, `FAILURE`, `PENDING`, …), if any. */
  checks: z.string().nullable().optional(),
  /**
   * Why it can't merge as it is, as the last poll saw it at `head` (§8.5):
   * failing required checks (their names) or a conflict; `null` when
   * neither.
   */
  blocked: z
    .looseObject({
      reason: z.enum(["checks", "conflict"]),
      checks: z.array(z.string()).optional(),
      head: z.string(),
    })
    .nullable()
    .optional(),
  /**
   * The head `checks`, `check_runs`, `mergeable` and `merge_state` were read
   * at: they say nothing about another one, so the views don't show them
   * once `head` has moved on.
   */
  polled_head: z.string().optional(),
  /**
   * Its checks at `polled_head` as the last poll read them (§8.5), for the
   * views: each check run and commit status, whether it is required, its
   * state and its link. Left out when that poll didn't read them (the rate
   * budget, an error), so `polled_at` always holds for them.
   */
  check_runs: z
    .array(
      z.looseObject({
        name: z.string().min(1),
        required: z.boolean(),
        state: z.enum(["pending", "passing", "failing"]),
        url: z.string().optional(),
      }),
    )
    .optional(),
  /**
   * An update of the branch the engine asked the forge for (§8.5 "Only
   * behind the base"), until a poll sees what became of it: the head it was
   * asked for, the base's head then, and when.
   */
  update: z
    .looseObject({ from: z.string(), base: z.string().optional(), asked_at: z.string() })
    .nullable()
    .optional(),
  /**
   * The heads the engine's own branch updates produced since its last push,
   * oldest first, each with the head it was made from: its next push may
   * replace them (§8.5 "Whose commits the push may replace").
   */
  own_heads: z.array(z.looseObject({ head: z.string(), from: z.string() })).optional(),
  /** When the last poll read it. */
  polled_at: z.string().optional(),
});
export type PrRecord = z.infer<typeof PrRecordSchema>;

export const PrsFileSchema = z.record(z.string(), z.record(z.string(), PrRecordSchema));
export type PrsFile = z.infer<typeof PrsFileSchema>;

// ── What the views show (§3.1, §13.3) ────────────────────────────────────────

/** A pull request's state as the views show it: draft or ready while open, merged or closed. */
export const PR_VIEW_STATES = ["draft", "ready", "merged", "closed"] as const;
export type PrViewState = (typeof PR_VIEW_STATES)[number];

/** A check's state, or the rollup of a pull request's checks. */
export const PR_CHECK_STATES = ["pending", "passing", "failing"] as const;
export type PrCheckState = (typeof PR_CHECK_STATES)[number];

/**
 * Whether an open pull request can merge (§8.5): `mergeable`, `behind` its
 * base (which requires branches to be up to date), a `conflict`, a `draft`
 * (the board marks it ready in human review), `waiting` (for what the board
 * does next, or for the person's decision on the ticket), `blocked` (failing
 * or pending required checks, or something the board can't do) or `unknown`
 * (the forge hasn't worked it out yet).
 */
export const PR_MERGE_STATES = [
  "mergeable",
  "behind",
  "conflict",
  "draft",
  "waiting",
  "blocked",
  "unknown",
] as const;
export type PrMergeState = (typeof PR_MERGE_STATES)[number];

/**
 * Where a ticket is, as far as its pull request goes (§8.5): `work` before
 * human review, `human_review` while the person decides, `integrating` once
 * it waits for the merge, `closed` when done or cancelled.
 */
export type PrStage = "work" | "human_review" | "integrating" | "closed";

/** What the views need besides the record to say why a pull request can't merge. */
export interface PrContext {
  stage: PrStage;
  /** Whether Approve posts the person's own approval (`[github] person_token_file`, Q7). */
  approves: boolean;
}

/** The {@link PrStage} of a ticket in `status`. */
export function prStage(workflow: Pick<Workflow, "states">, status: string): PrStage {
  const state = workflow.states.find((s) => s.id === status);
  if (state?.category === "done" || state?.category === "cancelled") return "closed";
  if (state?.category !== "review") return "work";
  const effects = (state.on_enter ?? []).map((e) => e.effect);
  if (effects.includes("integrate")) return "integrating";
  return effects.includes("notify") ? "human_review" : "work";
}

/** A check at a pull request's head as the last poll saw it (§8.5). */
export const PrCheckSchema = z.strictObject({
  name: z.string().min(1),
  /** Whether the base branch's rules require it. */
  required: z.boolean(),
  state: z.enum(PR_CHECK_STATES),
  /** Where its details are, if the forge gives it. */
  url: z.string().nullable(),
});
export type PrCheck = z.infer<typeof PrCheckSchema>;

/** A card's pull request badge (§3.1 Level 2). */
export const CardPrSchema = z.strictObject({
  number: z.int().positive(),
  url: z.string().min(1),
  state: z.enum(PR_VIEW_STATES),
  /** The rollup of its checks at its head; `null` without any. */
  checks: z.enum(PR_CHECK_STATES).nullable(),
  merge: z.enum(PR_MERGE_STATES),
});
export type CardPr = z.infer<typeof CardPrSchema>;

/** A ticket's pull request (§3.1 Ticket dialog, §13.3 `GET /v1/tickets/:key`). */
export const TicketPrSchema = z.strictObject({
  /** The forge it is on (§8.6). */
  forge: z.enum(PR_FORGES),
  /** `owner/name` of the repository. */
  repo: z.string().min(1),
  number: z.int().positive(),
  url: z.string().min(1),
  state: z.enum(PR_VIEW_STATES),
  auto_merge: z.boolean(),
  /** Its head commit as the last poll saw it, or the commit the engine pushed last. */
  head: z.string().nullable(),
  /**
   * The checks at its head, as the last poll read them; `null` when it didn't
   * read them (the rate budget, an error, a new head), or once it isn't open.
   */
  checks: z.array(PrCheckSchema).nullable(),
  merge: z.enum(PR_MERGE_STATES),
  /** Why it is `blocked`, or what it is `waiting` for, in words; `null` otherwise. */
  blocked_reason: z.string().nullable(),
  /** When the engine last polled it. */
  polled_at: z.string().nullable(),
  /** The step on it that is failing (its `pr_failed` item's reason), or `null`. */
  error: z.string().nullable(),
});
export type TicketPr = z.infer<typeof TicketPrSchema>;

/** The view state of a record's pull request; `null` until it is open (no number). */
function viewState(record: PrRecord): PrViewState | null {
  if (record.number === undefined || record.url === undefined) return null;
  if (record.state === "merged") return "merged";
  if (record.state === "closed") return "closed";
  return record.draft === true ? "draft" : "ready";
}

/** The rollup of a pull request's checks (GitHub's `statusCheckRollup` state) as the views name it. */
export function checksRollup(rollup: string | null | undefined): PrCheckState | null {
  if (rollup == null || rollup === "") return null;
  switch (rollup.toUpperCase()) {
    case "SUCCESS":
      return "passing";
    case "FAILURE":
    case "ERROR":
      return "failing";
    default:
      return "pending";
  }
}

/**
 * Whether a pull request can merge, from GitHub's `mergeable` and
 * `mergeStateStatus` (§8.5). GitHub reports most drafts as `BLOCKED`, so a
 * draft is one whatever that says, unless it conflicts or is behind.
 */
export function mergeStateOf(
  record: Pick<PrRecord, "draft" | "mergeable" | "merge_state">,
): PrMergeState {
  const mergeable = record.mergeable?.toUpperCase();
  const state = record.merge_state?.toUpperCase();
  if (mergeable === "CONFLICTING" || state === "DIRTY") return "conflict";
  if (state === "BEHIND") return "behind";
  if (record.draft === true || state === "DRAFT") return "draft";
  if (state === "BLOCKED") return "blocked";
  if (
    mergeable === "MERGEABLE" &&
    (state === "CLEAN" || state === "UNSTABLE" || state === "HAS_HOOKS")
  ) {
    return "mergeable";
  }
  return "unknown";
}

/**
 * The record without what was read at another head than its present one: a
 * push or an update by the engine moves `head` before the next poll.
 */
function atHead(record: PrRecord): PrRecord {
  if (record.polled_head !== undefined && record.polled_head === record.head) return record;
  return {
    ...record,
    checks: undefined,
    check_runs: undefined,
    mergeable: undefined,
    merge_state: undefined,
  };
}

/** A card's pull request badge from the ticket's record; `null` without a pull request. */
export function cardPr(record: PrRecord | undefined, context: PrContext): CardPr | null {
  if (record === undefined) return null;
  const state = viewState(record);
  if (state === null) return null;
  const read = atHead(record);
  return {
    number: record.number as number,
    url: record.url as string,
    state,
    checks: checksRollup(read.checks),
    merge: mergeView(read, context).merge,
  };
}

/**
 * Whether a pull request can merge, and why not (§8.5). GitHub's `BLOCKED`
 * alone isn't an obstacle: before the ticket integrates, a rule that isn't
 * met yet is what the board or the person's decision is there for.
 */
function mergeView(
  record: PrRecord,
  { stage, approves }: PrContext,
): { merge: PrMergeState; reason: string | null } {
  const merge = mergeStateOf(record);
  if (merge !== "blocked" || record.state === "merged" || record.state === "closed") {
    return { merge, reason: null };
  }
  const checks = checksReason(record);
  if (checks !== null) return { merge, reason: checks };
  switch (stage) {
    case "work":
      return { merge: "waiting", reason: "waits for the ticket's work and review" };
    case "human_review":
      return {
        merge: "waiting",
        reason: approves
          ? "waits for your decision: Approve posts your approval on it"
          : "waits for your decision; an approval its base branch requires has to be given on the forge",
      };
    default:
      return {
        merge,
        reason:
          "waits for something the board can't do, such as an approval or another rule of the base branch",
      };
  }
}

/** The checks that block a pull request, in words; `null` when they don't. */
function checksReason(record: PrRecord): string | null {
  const required = (record.check_runs ?? []).filter((c) => c.required);
  const failing = required.filter((c) => c.state === "failing").map((c) => c.name);
  if (failing.length > 0) return `required checks failing: ${failing.join(", ")}`;
  const pending = required.filter((c) => c.state === "pending").map((c) => c.name);
  if (pending.length > 0) return `required checks pending: ${pending.join(", ")}`;
  const rollup = checksRollup(record.checks);
  if (record.check_runs === undefined && (rollup === "failing" || rollup === "pending")) {
    return `checks ${rollup}; which ones hasn't been read yet`;
  }
  return null;
}

/**
 * A ticket's pull request as the views show it (§3.1, §13.3), from its
 * record; `error` is the reason of its open `pr_failed` item. `null`
 * without a pull request.
 */
export function ticketPr(
  record: PrRecord | undefined,
  context: PrContext,
  error: string | null,
): TicketPr | null {
  if (record === undefined) return null;
  const state = viewState(record);
  if (state === null) return null;
  const read = atHead(record);
  const runs = state === "draft" || state === "ready" ? read.check_runs : undefined;
  const { merge, reason } = mergeView(read, context);
  return {
    forge: record.forge ?? "github",
    repo: record.repo,
    number: record.number as number,
    url: record.url as string,
    state,
    auto_merge: record.auto_merge === true,
    head: record.head ?? record.pushed ?? null,
    checks:
      runs?.map((c) => ({
        name: c.name,
        required: c.required,
        state: c.state,
        url: c.url ?? null,
      })) ?? null,
    merge,
    blocked_reason: reason,
    polled_at: record.polled_at ?? null,
    error,
  };
}
