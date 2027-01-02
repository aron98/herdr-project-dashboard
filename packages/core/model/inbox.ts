/**
 * Inbox items (§3.1 Level 1, §11). They are derived, not stored. What is
 * stored, in `runtime/inbox.json`, are dismissals and the notices of events
 * that the files can't show afterwards (D40).
 */
import { z } from "zod";
import { DateTimeSchema, IdSchema, TicketKeySchema } from "./common.ts";
import { RunKindSchema } from "./run.ts";
import { StateCategorySchema } from "./workflow.ts";

/**
 * Something that waits because no account of the pool fits it now (§7.11):
 * a ready ticket's run that can't start, a review or rework run, or a
 * hand-off after a usage limit. The `accounts_exhausted` item lists them.
 */
export const AccountWaitSchema = z.strictObject({
  project: IdSchema,
  /** `null` for a planning or chat run's hand-off. */
  ticket: TicketKeySchema.nullable(),
  /** The ticket's title, or the chat's; `null` for a planning run. */
  title: z.string().nullable(),
  /** For a chat run's hand-off: its chat (§9.3), which the person can end. */
  chat: z.string().min(1).optional(),
  /** The kind of run that waits. */
  run_kind: RunKindSchema,
  /** For a hand-off: the run that stopped at the limit, which the person can act on. */
  run: z.string().min(1).nullable(),
  /** Whether it waits for a hand-off (`true`) or to start (`false`). */
  handoff: z.boolean(),
  /** When an account that fits it is available again. */
  until: DateTimeSchema,
  /** Since when it waits. */
  since: DateTimeSchema,
});
export type AccountWait = z.infer<typeof AccountWaitSchema>;

export const INBOX_KINDS = [
  "agent_blocked",
  "human_review",
  "review_exhausted",
  "agent_stopped",
  "state_removed",
  "integration_failed",
  "pr_closed",
  "pr_blocked",
  "pr_failed",
  "pr_merged",
  "due",
  "draft",
  "triage",
  "schedule_skipped",
  "auto_done",
  "sync_conflict",
  "sync_failed",
  "sync_refused",
  "sync_unlinked",
  "update_available",
  "update_failed",
  "update_done",
  "accounts_exhausted",
  "elevation",
] as const;
export const InboxKindSchema = z.enum(INBOX_KINDS);
export type InboxKind = z.infer<typeof InboxKindSchema>;

/** Default kind weights for ranking (§11); configurable with `[inbox.weights]`. */
export const DEFAULT_INBOX_WEIGHTS: Readonly<Record<InboxKind, number>> = {
  agent_blocked: 100,
  human_review: 80,
  review_exhausted: 80,
  agent_stopped: 70,
  state_removed: 70,
  integration_failed: 70,
  pr_closed: 80,
  pr_blocked: 75,
  pr_failed: 70,
  pr_merged: 70,
  accounts_exhausted: 65,
  due: 60,
  draft: 50,
  triage: 40,
  schedule_skipped: 10,
  auto_done: 5,
  sync_conflict: 75,
  sync_failed: 70,
  sync_refused: 30,
  sync_unlinked: 10,
  update_failed: 30,
  update_available: 10,
  update_done: 1,
  elevation: 85,
};

/**
 * The engine's own updates (§4.6): items without a ticket or project, shown
 * in the unfiltered inbox only (§11).
 */
export const UPDATE_INBOX_KINDS = ["update_available", "update_failed", "update_done"] as const;
export type UpdateInboxKind = (typeof UPDATE_INBOX_KINDS)[number];

export function isUpdateInboxKind(kind: InboxKind): kind is UpdateInboxKind {
  return (UPDATE_INBOX_KINDS as readonly InboxKind[]).includes(kind);
}

/** Only informational kinds can be dismissed (§3.1). */
export const DISMISSIBLE_INBOX_KINDS: readonly InboxKind[] = [
  "auto_done",
  "schedule_skipped",
  "state_removed",
  "sync_refused",
  "sync_unlinked",
  ...UPDATE_INBOX_KINDS,
];

/** New items of these kinds are also shown as a toast; the others are only counted (§3.2, D32). */
export const TOAST_INBOX_KINDS: readonly InboxKind[] = [
  "human_review",
  "agent_blocked",
  "agent_stopped",
  "review_exhausted",
  "due",
  "pr_closed",
  "accounts_exhausted",
  "pr_blocked",
  "sync_conflict",
  "update_failed",
  "elevation",
];

/** A field of a linked ticket that waits as a conflict (§14.5), with both sides' values. */
export const InboxConflictSchema = z.strictObject({
  field: z.string().min(1),
  board: z.unknown(),
  github: z.unknown(),
});
export type InboxConflict = z.infer<typeof InboxConflictSchema>;

export const InboxItemSchema = z
  .strictObject({
    id: z.string().min(1),
    kind: InboxKindSchema,
    /** `null` only for the engine's update items (§4.6) and `accounts_exhausted`, one item for the whole pool (§11). */
    project: IdSchema.nullable(),
    /**
     * Absent for items about a project rather than a ticket: a draft, or a
     * planning run that is blocked or stopped, or a chat run that is blocked
     * (it names its run), or its failing issue sync.
     */
    ticket: TicketKeySchema.nullable(),
    run: z.string().min(1).nullish(),
    /**
     * The kind of the item's run (`implement`, `review`, `plan` or `chat`), on an
     * item that names a run: only an implementation run can be taken over,
     * and a blocked run of another kind only cancelled (§7.8).
     */
    run_kind: RunKindSchema.nullish(),
    /**
     * On an `agent_stopped` item whose run only the stop grace ended (§7.8):
     * its agent rests in its terminal and may have asked something.
     */
    rested: z.literal(true).optional(),
    /** The chat of the item's run, for a chat run (§9.3). */
    chat: z.string().min(1).nullish(),
    /**
     * The category of the ticket's state, on an item that names a run of a
     * ticket: a run is restarted or taken over only while its ticket is in
     * an `active` state (§7.8). Absent when the workflow doesn't have the
     * ticket's state.
     */
    state_category: StateCategorySchema.nullish(),
    draft: z.string().min(1).nullish(),
    schedule: IdSchema.nullish(),
    /** The release an update item is about (§4.6). */
    version: z.string().min(1).nullish(),
    /** Why the item is here, such as "node unreachable" (§7.3). */
    reason: z.string().optional(),
    /** On a `sync_conflict` item: the fields that wait (§14.5). */
    conflicts: z.array(InboxConflictSchema).optional(),
    /** For `accounts_exhausted`: the earliest time an account that fits is available again. */
    until: DateTimeSchema.optional(),
    /** For `accounts_exhausted`: what waits for an account (§7.11). */
    waiting: z.array(AccountWaitSchema).optional(),
    since: DateTimeSchema,
    rank: z.number(),
  })
  .superRefine((item, ctx) => {
    if (isUpdateInboxKind(item.kind)) {
      if (item.project !== null || item.ticket !== null) {
        ctx.addIssue({
          code: "custom",
          message: `a ${item.kind} item has no project or ticket`,
          path: ["project"],
        });
      }
      return;
    }
    if ((item.project === null) !== (item.kind === "accounts_exhausted")) {
      ctx.addIssue({
        code: "custom",
        message:
          item.kind === "accounts_exhausted"
            ? "an accounts_exhausted item is about the pool, not a project"
            : `a ${item.kind} item names its project`,
        path: ["project"],
      });
    }
    if (item.kind === "accounts_exhausted") {
      if (item.waiting === undefined || item.until === undefined) {
        ctx.addIssue({
          code: "custom",
          message: "an accounts_exhausted item says what waits and until when",
          path: ["waiting"],
        });
      }
      return;
    }
    if (item.kind === "draft" && item.draft == null) {
      ctx.addIssue({ code: "custom", message: "a draft item names its draft", path: ["draft"] });
    }
    const ofProject = item.kind === "draft" || item.kind === "sync_failed";
    if (!ofProject && item.ticket === null && item.run == null) {
      ctx.addIssue({
        code: "custom",
        message: `a ${item.kind} item names its ticket or its run`,
        path: ["ticket"],
      });
    }
  });
export type InboxItem = z.infer<typeof InboxItemSchema>;

/**
 * Kinds raised by an event the files can't show afterwards: a workflow change
 * moved the ticket, a merge failed, a schedule run was skipped, a ticket was
 * closed without human review, a node was unreachable. The engine records
 * them as notices (D40).
 */
export const NOTICE_INBOX_KINDS = [
  "state_removed",
  "integration_failed",
  "pr_closed",
  "pr_blocked",
  "pr_failed",
  "pr_merged",
  "schedule_skipped",
  "auto_done",
  "agent_stopped",
  "sync_failed",
  "sync_refused",
  "sync_unlinked",
] as const;
export const InboxNoticeKindSchema = z.enum(NOTICE_INBOX_KINDS);
export type InboxNoticeKind = z.infer<typeof InboxNoticeKindSchema>;

/** The issue sync's notices (§14): their items don't depend on the ticket's state. */
export function isSyncNotice(kind: InboxNoticeKind): boolean {
  return kind === "sync_failed" || kind === "sync_refused" || kind === "sync_unlinked";
}

/**
 * An event the engine raised, at `since`. Its inbox item stays while the
 * cause holds: `schedule_skipped` while its ticket (the schedule's open one)
 * isn't done or cancelled; `sync_failed` until the engine drops it (the sync
 * works again); `sync_refused` and `sync_unlinked` until dismissed; every other kind while its ticket has stayed in
 * `status` since the notice was raised, so a later return to that state
 * doesn't bring it back. The engine raises a notice at or after the change
 * it reports.
 */
export const InboxNoticeSchema = z
  .strictObject({
    kind: InboxNoticeKindSchema,
    project: IdSchema,
    /** `null` for `sync_failed`, which is about its project. */
    ticket: TicketKeySchema.nullable(),
    /**
     * The ticket's state when the event happened (for `state_removed`, the
     * state it moved to). Not used for
     * `schedule_skipped` and the issue sync's notices.
     */
    status: IdSchema.optional(),
    /** For `schedule_skipped`: the schedule whose run was skipped. */
    schedule: IdSchema.optional(),
    /** Why the item is here, such as "node unreachable" (§7.3). */
    reason: z.string().optional(),
    /** When the notice was raised. */
    since: DateTimeSchema,
  })
  .superRefine((notice, ctx) => {
    if (notice.ticket === null && notice.kind !== "sync_failed") {
      ctx.addIssue({
        code: "custom",
        message: `a ${notice.kind} notice names its ticket`,
        path: ["ticket"],
      });
    }
    const needsStatus = notice.kind !== "schedule_skipped" && !isSyncNotice(notice.kind);
    if (needsStatus && notice.status === undefined) {
      ctx.addIssue({
        code: "custom",
        message: `a ${notice.kind} notice names the ticket's state`,
        path: ["status"],
      });
    }
  });
export type InboxNotice = z.infer<typeof InboxNoticeSchema>;

export const InboxDismissalSchema = z.strictObject({ id: z.string().min(1), at: DateTimeSchema });
export type InboxDismissal = z.infer<typeof InboxDismissalSchema>;

/** `runtime/inbox.json` (§5.1): notices and dismissals. */
export const InboxFileSchema = z.strictObject({
  notices: z.array(InboxNoticeSchema).optional(),
  dismissed: z.array(InboxDismissalSchema),
});
export type InboxFile = z.infer<typeof InboxFileSchema>;

/** When a ticket entered a state, as the engine recorded it. */
export const StateEntrySchema = z.strictObject({ status: IdSchema, at: DateTimeSchema });
export type StateEntry = z.infer<typeof StateEntrySchema>;

/**
 * `runtime/entered.json` (§11): when each ticket entered its state, recorded
 * by the engine as it moves tickets, by project slug and ticket key. Git
 * history alone can't tell a ticket that left its state and came back within
 * one commit batch from one that stayed; this record can, across restarts.
 */
export const EnteredFileSchema = z.record(IdSchema, z.record(TicketKeySchema, StateEntrySchema));
export type EnteredFile = z.infer<typeof EnteredFileSchema>;
