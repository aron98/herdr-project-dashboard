/**
 * A linked project's sync record, `runtime/sync/<slug>.json` (§5.1, §14.5):
 * the link itself, each linked ticket's base, and the poll cursor. The
 * engine's own file: one that is invalid is reported and never written over.
 */
import { z } from "zod";
import {
  DateTimeSchema,
  IdSchema,
  PrioritySchema,
  RepoNameSchema,
  RiskSchema,
  TicketKeySchema,
  TicketTypeSchema,
} from "../model/common.ts";

/** What `--import` takes at the first import (§14.6). */
export const SYNC_IMPORTS = ["open", "all", "none"] as const;
export type SyncImport = (typeof SYNC_IMPORTS)[number];

/** The board's side of a ticket's base: its synced fields as both sides last agreed (§14.5). */
export const BoardBaseSchema = z.strictObject({
  title: z.string(),
  body: z.string(),
  type: TicketTypeSchema,
  labels: z.array(z.string()),
  priority: PrioritySchema,
  risk: RiskSchema.nullable(),
  status: IdSchema,
  parent: TicketKeySchema.nullable(),
  depends_on: z.array(TicketKeySchema),
});
export type BoardBase = z.infer<typeof BoardBaseSchema>;

/**
 * The issue's side of a field whose two sides differ (§14.5): a value left
 * on GitHub, or a field waiting as a conflict. As `IssueValues` gives them;
 * `parent` and `depends_on` as issue numbers. `status` is kept once read
 * even when both sides agree: what it says of a state depends on the
 * workflow and `[sync] status`, which may change; it is empty after such a
 * change, until the issue is read again.
 */
export const GitHubSideSchema = z.strictObject({
  title: z.string().optional(),
  body: z.string().optional(),
  labels: z.array(z.string()).optional(),
  type: z.array(z.string()).optional(),
  priority: z.array(z.string()).optional(),
  risk: z.array(z.string()).optional(),
  status: z.array(z.string()).optional(),
  parent: z.int().positive().nullable().optional(),
  depends_on: z.array(z.int().positive()).optional(),
});
export type GitHubSide = z.infer<typeof GitHubSideSchema>;
export type BaseField = keyof GitHubSide;

/** A relationship left alone on GitHub (§14.3): the ticket's issue has it, the ticket doesn't. */
export const GitHubOnlySchema = z.strictObject({
  relation: z.enum(["parent", "blocked_by"]),
  /** The other issue's number, in the linked repository. */
  issue: z.int().positive(),
  reason: z.string(),
});
export type GitHubOnly = z.infer<typeof GitHubOnlySchema>;

/**
 * The latest of an issue's timeline events, or of its body's edits, that the
 * sync has read (§14.5). GitHub's times are whole seconds, so those of the
 * latest second are kept by id: another one may still come in it.
 */
export const SeenMarkSchema = z.strictObject({
  at: DateTimeSchema,
  ids: z.array(z.string()),
});
export type SeenMark = z.infer<typeof SeenMarkSchema>;

/** A linked ticket's base (§14.5). */
export const TicketBaseSchema = z.strictObject({
  /** Its issue's number. */
  issue: z.int().positive(),
  /** The issue's `updated_at` when last read or written. */
  updated_at: DateTimeSchema.nullable(),
  /**
   * Why `updated_at` may stand for more than the sync has read (§14.6): the
   * issue was `written`, or got its hidden `line`, after it was read, or was
   * `read` in the very second it changed. The next poll reads it again.
   */
  unsettled: z.enum(["read", "line", "written"]).optional(),
  /** When the ticket was last synced. */
  synced_at: DateTimeSchema,
  board: BoardBaseSchema,
  /** The issue's side of each field whose sides differ. */
  github: GitHubSideSchema,
  /** Fields left on GitHub (§14.5): each side's changes are measured against its own. */
  left: z.array(z.string()),
  /** Fields changed on both sides to different values, waiting for the person (§14.5). */
  conflicts: z.array(z.string()),
  /** Since when a field waits; absent without a conflict. */
  conflicts_since: DateTimeSchema.optional(),
  /** Relationships left alone on GitHub (§14.3). */
  github_only: z.array(GitHubOnlySchema),
  /** Relationships to issues in other repositories, by URL (§14.3). */
  outside: z.array(z.string()),
  /** Its type was worked out from its sub-issues (§14.3). */
  worked_out: z.boolean().optional(),
  /**
   * Relationships the ticket has that aren't on GitHub because the other
   * ticket has no issue yet (held in triage, or closed and not exported,
   * §14.5). The board's side leaves them out, as GitHub has nothing, so the
   * sync writes them as the board's change once the other ticket has one.
   */
  pending: z.array(z.enum(["parent", "depends_on"])).optional(),
  /** Up to where the sync has read the issue's timeline and its body's edits (§14.5). */
  seen: z.strictObject({ events: SeenMarkSchema, edits: SeenMarkSchema }).optional(),
  /**
   * The same as of a write of the issue's fields under way: still there after
   * one cut short, so what it wrote over is told from what it had read (§14.5).
   */
  writing: z.strictObject({ events: SeenMarkSchema, edits: SeenMarkSchema }).optional(),
  /** Its sub-issues when last read: a new one without a ticket is imported (§14.3). */
  sub_issues: z.array(z.int().positive()).optional(),
  /**
   * Its issue became a ticket, but the writes that end that aren't done (§14.6):
   * the hidden line, what is taken off a new issue, its relationships. `read`
   * is the issue as it was taken in, until its fields are written; `old` for
   * one from before the link, whose values and relationships stay.
   */
  importing: z
    .strictObject({
      old: z.boolean(),
      read: z
        .strictObject({
          updated_at: DateTimeSchema,
          /** Its labels, each with who set it. */
          labels: z.record(z.string(), z.string().nullable()),
          type: z.string().nullable(),
          type_by: z.string().nullable(),
          option: z.string().nullable(),
        })
        .optional(),
    })
    .optional(),
  /** What the board took off a new issue: labels and an issue type nobody in `people` set (§14.5). */
  removed: z.array(z.string()).optional(),
});
export type TicketBase = z.infer<typeof TicketBaseSchema>;

/** A new issue as its import read it ({@link TicketBaseSchema} `importing`). */
export type ImportedRead = NonNullable<NonNullable<TicketBase["importing"]>["read"]>;

/** Issues the sync refused to match: they carry one ticket's hidden line (§14.3). */
export const RefusedMatchSchema = z.strictObject({
  ticket: TicketKeySchema,
  issues: z.array(z.int().positive()),
  reason: z.string(),
});
export type RefusedMatch = z.infer<typeof RefusedMatchSchema>;

/**
 * A ticket whose `external` names an issue of the linked repository that
 * the repository's issues don't include, for example a deleted or
 * transferred one: the link neither matches nor exports it (§14.6).
 */
export const MissingIssueSchema = z.strictObject({
  ticket: TicketKeySchema,
  issue: z.int().positive(),
});
export type MissingIssue = z.infer<typeof MissingIssueSchema>;

/** An entry of a ticket's `## Comments` the sync has seen (§14.4). */
export const SeenEntrySchema = z.strictObject({
  /** The time on its `###` line. */
  at: z.string(),
  /** A hash of its text. */
  hash: z.string(),
  /** Who wrote it. */
  by: z.enum(["person", "run", "github", "system"]),
  /** The GitHub comment it is, once it is one. */
  github: z.int().positive().optional(),
  /** The person's, to be posted, or updated, on GitHub. */
  post: z.boolean().optional(),
  /** A hash of the comment's text on GitHub, while it isn't the entry's (§14.4). */
  was: z.string().optional(),
  /**
   * The hidden id of the comment it is posted as, from before the post until
   * the ticket's entry has its comment's id: an edit made meanwhile is of this
   * same entry, and a comment whose post got no answer is found by it (§14.4).
   */
  posting: z.string().optional(),
  /**
   * A hash of the text a write under way sends: still there after one cut
   * short, or without an answer, so GitHub may have it (§14.4).
   */
  sent: z.string().optional(),
  /**
   * The comment's edits, by id, when an update of it was begun: still there
   * after one cut short, so what it wrote over is still told of (§14.4).
   */
  writing: z.array(z.string()).optional(),
});
export type SeenEntry = z.infer<typeof SeenEntrySchema>;

export const SyncRecordSchema = z.strictObject({
  version: z.literal(1),
  /** The linked repository, `owner/name`. */
  repo: RepoNameSchema,
  /** How the link was made, and whether its first import and export are done (§14.1, §14.6). */
  link: z.strictObject({
    at: DateTimeSchema,
    import: z.enum(SYNC_IMPORTS),
    into: IdSchema,
    done: z.boolean(),
    /**
     * The issues its first import makes tickets of so far, each listed
     * before its ticket is made, so a link that goes on after a failure or
     * a restart knows the tickets it made, and still gives them their
     * relationships (§14.6).
     */
    imported: z.array(z.int().positive()).optional(),
    /**
     * The tickets its first export makes issues of so far, each listed
     * before its issue is made, so a link that goes on knows the issues it
     * made, and still sets their relationships (§14.6).
     */
    exported: z.array(TicketKeySchema).optional(),
    /**
     * The highest issue number the link saw: an issue above it is new
     * (§14.5), one below it that has no ticket was left out by `import`.
     */
    newest: z.int().nonnegative().optional(),
  }),
  /** The poll's cursor: the newest `updated_at` read, less a minute (§14.6). */
  cursor: DateTimeSchema.nullable(),
  /** Linked tickets' bases, by key. */
  tickets: z.record(TicketKeySchema, TicketBaseSchema),
  /** Issues matched to no ticket because their hidden lines clash (§14.3). */
  refused: z.array(RefusedMatchSchema),
  /** Tickets linked to issues the repository doesn't list (§14.6). */
  missing: z.array(MissingIssueSchema).optional(),
  /** The `## Comments` entries the sync has seen, by ticket (§14.4). */
  entries: z.record(TicketKeySchema, z.array(SeenEntrySchema)).optional(),
  /** Tickets whose issue is gone: exported again only when asked (§14.5). */
  unlinked: z.array(TicketKeySchema).optional(),
  /** Tickets being exported, listed before their issue is made. */
  exporting: z.array(TicketKeySchema).optional(),
  /** Issues linked whose existing comments are still to come in (§14.4). */
  comments_due: z.array(z.int().positive()).optional(),
  /** Issues to read again at the next sync: what they changed isn't settled yet. */
  again: z.array(z.int().positive()).optional(),
  /**
   * The `[sync] status` the bases' states were read with: under another one
   * the issue shows its state elsewhere, which isn't a change on GitHub.
   */
  status: z.enum(["label", "project", "none"]).optional(),
  /** When every linked issue was last looked up (§14.5). */
  swept_at: DateTimeSchema.optional(),
});
export type SyncRecord = z.infer<typeof SyncRecordSchema>;
