/**
 * A ticket's pull request as the engine last saw it (`runtime/prs.json`,
 * §5.1, §8.5).
 */
import { z } from "zod";

/** The state of a pull request. */
export const PR_STATES = ["open", "closed", "merged"] as const;
export type PrState = (typeof PR_STATES)[number];

/**
 * A ticket's pull request. Its number, address, id and state are there once
 * it is open: a push that landed before the pull request opened has a
 * record without them.
 */
export const PrRecordSchema = z.looseObject({
  /** `owner/name` of the repository. */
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
  /** The run whose submission the title and body were written for last. */
  opened_run: z.string().optional(),
  /** A run whose push was refused (commits the board didn't push): not tried again (§8.5). */
  refused_run: z.string().optional(),
  /** The highest review round posted on it. */
  reviews_posted: z.int().nonnegative(),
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
