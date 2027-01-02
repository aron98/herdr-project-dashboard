/**
 * The read endpoints' view shapes (§13.3) that the engine computes and the
 * mods and web board draw: the pulse (§3.1 Level 0) and a project's board
 * (§3.1 Level 2). As zod schemas, they reach the mods' generated
 * `contract.js` as JSDoc types.
 */
import { z } from "zod";
import {
  DateTimeSchema,
  IdSchema,
  PrioritySchema,
  RiskSchema,
  TicketTypeSchema,
} from "./common.ts";
import { ProjectPauseSchema } from "./pause.ts";
import { CardPrSchema } from "./pr.ts";
import { StateCategorySchema } from "./workflow.ts";

// ── Pulse (§3.1 Level 0) ──────────────────────────────────────────────────────

/** Progress over leaf tickets (§3.1): `done ÷ (all − cancelled)`. */
export const ProgressSchema = z.strictObject({
  /** Leaf tickets in a `done` state. */
  done: z.int().nonnegative(),
  /** Leaf tickets that aren't cancelled. */
  total: z.int().nonnegative(),
  /** `done ÷ total` as a whole percentage, rounded down; `null` when `total` is 0. */
  percent: z.int().min(0).max(100).nullable(),
});
export type Progress = z.infer<typeof ProgressSchema>;

/** `⏲` (§3.1, §10): a project's earliest next scheduled run. */
export const NextRunSchema = z.strictObject({
  /** The schedule's id. */
  schedule: z.string().min(1),
  /** ISO 8601 date-time, UTC. */
  at: DateTimeSchema,
});
export type NextRun = z.infer<typeof NextRunSchema>;

/** A project's most urgent state, most urgent first (§3.1). */
export const PULSE_STATES = ["blocked", "needs_you", "working", "idle"] as const;
export const PulseStateSchema = z.enum(PULSE_STATES);
export type PulseState = z.infer<typeof PulseStateSchema>;

/** One project's row in the pulse drawer (§3.1). */
export const PulseRowSchema = z.strictObject({
  /** The project's slug. */
  project: IdSchema,
  progress: ProgressSchema,
  /** `⚑`: open inbox items of this project. */
  inbox: z.int().nonnegative(),
  /** `●`: agent runs in progress. */
  running: z.int().nonnegative(),
  /** `⛔`: blocked tickets. */
  blocked: z.int().nonnegative(),
  /** `⏲`: the next scheduled run, if any. */
  next_run: NextRunSchema.nullable(),
  state: PulseStateSchema,
  /** While nothing starts in the project (§7.1). */
  paused: ProjectPauseSchema.exactOptional(),
});
export type PulseRow = z.infer<typeof PulseRowSchema>;

/** `GET /v1/pulse`: one row per loaded project, in slug order. */
export const PulseSchema = z.strictObject({
  rows: z.array(PulseRowSchema),
  /** Open inbox items across projects: the Dock badge (§3.1). */
  inbox: z.int().nonnegative(),
  /** While everything is paused (§7.1): since when. */
  paused: z.strictObject({ since: DateTimeSchema }).exactOptional(),
});
export type Pulse = z.infer<typeof PulseSchema>;

// ── Board (§3.1 Level 2) ──────────────────────────────────────────────────────

/**
 * What a card's glyph shows (§3.1 Level 2), most important first: `done`
 * (✓) or `cancelled` for closed states; `blocked` (⛔) for a blocked run, or
 * for a ticket in a `todo` or `active` state whose dependencies aren't done;
 * `working` (●) for a run in progress; `deferred` (⏲) for a `todo` ticket
 * whose `not_before` hasn't passed; `merging` (⧗) in a `review` state with the
 * `integrate` effect; `review` (◐) in another `review` state; `ready` (◌)
 * otherwise.
 */
export const CARD_STATES = [
  "ready",
  "working",
  "blocked",
  "review",
  "merging",
  "deferred",
  "done",
  "cancelled",
] as const;
export const CardStateSchema = z.enum(CARD_STATES);
export type CardState = z.infer<typeof CardStateSchema>;

/** A card: one leaf ticket on the board. */
export const CardSchema = z.strictObject({
  key: z.string().min(1),
  title: z.string(),
  type: TicketTypeSchema,
  status: z.string(),
  state: CardStateSchema,
  /** Blocked cards are dimmed. */
  dimmed: z.boolean(),
  priority: PrioritySchema.nullable(),
  labels: z.array(z.string()),
  /** The `node:<name>` label's name, if any (§7.3). */
  node: z.string().nullable(),
  risk: RiskSchema.nullable(),
  not_before: z.string().nullable(),
  due: z.string().nullable(),
  /**
   * Whether `not_before` is still ahead (§10): the `⏲` badge. Decided by the
   * engine, where a date alone starts at midnight in the host's time zone (D39).
   */
  deferred: z.boolean(),
  /** Whether `due` has passed (§10): the `⏰` badge turns red. Decided as `deferred`. */
  overdue: z.boolean(),
  depends_on: z.array(z.string()),
  /** Dependencies that aren't done (D37), for highlighting and the ⛔ reason. */
  waiting_for: z.array(z.string()),
  /** Whether the body has no `## Acceptance criteria` section: a warning badge (§5.2). */
  no_criteria: z.boolean(),
  /** The id of the ticket's run in progress, if any (for "go to agent", §7.10). */
  run: z.string().nullable(),
  /**
   * Why the ticket's node can't take it (§7.3), such as "node unreachable",
   * while its inbox item is open: a warning badge. Null otherwise.
   */
  node_warning: z.string().nullable(),
  /**
   * Its pull request's badge under `pr` (§3.1, §8.5): number, draft, ready
   * or merged, its checks and whether it can merge; `null` without one.
   */
  pr: CardPrSchema.nullable(),
  /**
   * The issue it is mirrored as in a linked project (§3.1, §14), and whether
   * a field of it waits on a conflict (§14.5); `null` without one.
   */
  issue: z
    .strictObject({ number: z.int().positive(), url: z.string(), conflict: z.boolean() })
    .nullable(),
});
export type Card = z.infer<typeof CardSchema>;

/** A board column: a workflow state that isn't `hidden_on_board`. */
export const ColumnSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string(),
  category: StateCategorySchema,
  collapsed: z.boolean(),
});
export type Column = z.infer<typeof ColumnSchema>;

/** A swimlane: the leaf tickets of one parent, or of none. */
export const LaneSchema = z.strictObject({
  /** The parent's key, or `null` for the "No parent" lane. */
  parent: z.string().nullable(),
  /** The parent's title; `null` for "No parent" or a parent that isn't loaded. */
  title: z.string().nullable(),
  type: TicketTypeSchema.nullable(),
  status: z.string().nullable(),
  progress: ProgressSchema,
  /** Cards by column id, in dispatch order; every column has an entry. */
  cells: z.record(z.string(), z.array(CardSchema)),
});
export type Lane = z.infer<typeof LaneSchema>;

/** `GET /v1/projects/:slug/board`: columns, lanes and cards in display order. */
export const BoardSchema = z.strictObject({
  project: IdSchema,
  columns: z.array(ColumnSchema),
  lanes: z.array(LaneSchema),
  /** While nothing starts in the project (§7.1). */
  paused: ProjectPauseSchema.exactOptional(),
});
export type Board = z.infer<typeof BoardSchema>;
