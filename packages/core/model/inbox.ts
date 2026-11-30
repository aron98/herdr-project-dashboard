/** Inbox items (§3.1 Level 1, §11). They are derived, not stored; only dismissals are. */
import { z } from "zod";
import { DateTimeSchema, IdSchema, TicketKeySchema } from "./common.ts";

export const INBOX_KINDS = [
  "agent_blocked",
  "human_review",
  "review_exhausted",
  "agent_stopped",
  "state_removed",
  "integration_failed",
  "due",
  "draft",
  "triage",
  "schedule_skipped",
  "auto_done",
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
  due: 60,
  draft: 50,
  triage: 40,
  schedule_skipped: 10,
  auto_done: 5,
};

/** Only informational kinds can be dismissed (§3.1). */
export const DISMISSIBLE_INBOX_KINDS: readonly InboxKind[] = [
  "auto_done",
  "schedule_skipped",
  "state_removed",
];

export const InboxItemSchema = z
  .strictObject({
    id: z.string().min(1),
    kind: InboxKindSchema,
    project: IdSchema,
    /** Absent for items about a project rather than a ticket, such as a draft. */
    ticket: TicketKeySchema.nullable(),
    run: z.string().min(1).nullish(),
    draft: z.string().min(1).nullish(),
    schedule: IdSchema.nullish(),
    /** Why the item is here, such as "node unreachable" (§7.3). */
    reason: z.string().optional(),
    since: DateTimeSchema,
    rank: z.number(),
  })
  .superRefine((item, ctx) => {
    if (item.kind === "draft" && item.draft == null) {
      ctx.addIssue({ code: "custom", message: "a draft item names its draft", path: ["draft"] });
    }
    if (item.kind !== "draft" && item.ticket === null) {
      ctx.addIssue({
        code: "custom",
        message: `a ${item.kind} item names its ticket`,
        path: ["ticket"],
      });
    }
  });
export type InboxItem = z.infer<typeof InboxItemSchema>;

/** `runtime/inbox.json` (§5.1). */
export const InboxDismissalsSchema = z.strictObject({
  dismissed: z.array(z.strictObject({ id: z.string().min(1), at: DateTimeSchema })),
});
export type InboxDismissals = z.infer<typeof InboxDismissalsSchema>;
