/** Drafts: breakdown proposals from a planning run (§9.1) or a chat (§9.3), `drafts/<id>.json`. */
import { z } from "zod";
import { ChatIdSchema, ChatTitleSchema } from "./chat.ts";
import {
  DateTimeSchema,
  IdSchema,
  NonBlankStringSchema,
  PrioritySchema,
  TicketKeySchema,
  TicketTypeSchema,
  uniqueItems,
} from "./common.ts";
import { PermissionSetNameSchema } from "./permissions.ts";
import { isValidParentType } from "./ticket.ts";

/** A local reference to a proposed ticket inside its draft. */
export const DraftRefSchema = IdSchema;

/** A set a draft ticket asks for (§9.1, §7.12), always with why; the run is who asked. */
export const DraftPermissionSchema = z.strictObject({
  set: PermissionSetNameSchema,
  reason: NonBlankStringSchema,
});
export type DraftPermission = z.infer<typeof DraftPermissionSchema>;

/** A draft ticket's `permissions`: each set once. */
export const DraftPermissionsSchema = z.array(DraftPermissionSchema).superRefine((entries, ctx) =>
  uniqueItems(
    entries.map((e) => e.set),
    ctx,
  ),
);

export interface DraftTicket {
  ref: string;
  type: z.infer<typeof TicketTypeSchema>;
  title: string;
  /** Description and acceptance criteria, as in a ticket body. */
  body: string;
  /** Refs of other proposed tickets, or keys of existing tickets. */
  depends_on?: string[] | undefined;
  labels?: string[] | undefined;
  priority?: number | undefined;
  /** Whether Accept creates it; default true (§9.1). */
  checked?: boolean | undefined;
  /** Sets its runs need, asked by the run that drafted it (§7.12); Accept grants none. */
  permissions?: DraftPermission[] | undefined;
  children?: DraftTicket[] | undefined;
}

export const DraftTicketSchema: z.ZodType<DraftTicket> = z.strictObject({
  ref: DraftRefSchema,
  type: TicketTypeSchema,
  title: NonBlankStringSchema,
  body: z.string(),
  depends_on: z.array(z.union([TicketKeySchema, DraftRefSchema])).optional(),
  labels: z.array(z.string().min(1)).optional(),
  priority: PrioritySchema.optional(),
  checked: z.boolean().optional(),
  permissions: DraftPermissionsSchema.optional(),
  get children() {
    return z.array(DraftTicketSchema).optional();
  },
});

/** What the planner submits with `board draft submit`. */
export const DraftSubmissionSchema = z
  .strictObject({ tickets: z.array(DraftTicketSchema).min(1) })
  .superRefine((draft, ctx) => checkDraftTree(draft.tickets, ctx));
export type DraftSubmission = z.infer<typeof DraftSubmissionSchema>;

/** What a chat submits with `board draft submit` (§9.3): also a title, in the agent's own words. */
export const ChatDraftSubmissionSchema = z
  .strictObject({ title: ChatTitleSchema, tickets: z.array(DraftTicketSchema).min(1) })
  .superRefine((draft, ctx) => checkDraftTree(draft.tickets, ctx));
export type ChatDraftSubmission = z.infer<typeof ChatDraftSubmissionSchema>;

export const DraftSchema = z
  .strictObject({
    id: z.string().min(1),
    project: IdSchema,
    run: z.string().min(1),
    /** The chat that proposed it (§9.3). */
    chat: ChatIdSchema.optional(),
    prompt: z.string(),
    created: DateTimeSchema,
    tickets: z.array(DraftTicketSchema).min(1),
  })
  .superRefine((draft, ctx) => checkDraftTree(draft.tickets, ctx));
export type Draft = z.infer<typeof DraftSchema>;

/** Unique refs, known dependencies and the parent-type rule of §5.2 along the tree. */
function checkDraftTree(roots: readonly DraftTicket[], ctx: z.RefinementCtx) {
  const refs = new Set<string>();
  const all: { ticket: DraftTicket; path: PropertyKey[] }[] = [];
  const walk = (tickets: readonly DraftTicket[], path: PropertyKey[], parent?: DraftTicket) => {
    for (const [i, ticket] of tickets.entries()) {
      const here = [...path, i];
      if (refs.has(ticket.ref)) {
        ctx.addIssue({
          code: "custom",
          message: `duplicate ref ${ticket.ref}`,
          path: [...here, "ref"],
        });
      }
      refs.add(ticket.ref);
      if (parent && !isValidParentType(ticket.type, parent.type)) {
        ctx.addIssue({
          code: "custom",
          message: `a ${ticket.type} can't be under a ${parent.type}`,
          path: [...here, "type"],
        });
      }
      all.push({ ticket, path: here });
      walk(ticket.children ?? [], [...here, "children"], ticket);
    }
  };
  walk(roots, ["tickets"]);
  for (const { ticket, path } of all) {
    for (const [j, dep] of (ticket.depends_on ?? []).entries()) {
      if (dep === ticket.ref) {
        ctx.addIssue({
          code: "custom",
          message: "a ticket can't depend on itself",
          path: [...path, "depends_on", j],
        });
      } else if (!refs.has(dep) && !TicketKeySchema.safeParse(dep).success) {
        ctx.addIssue({
          code: "custom",
          message: `unknown ref ${dep}`,
          path: [...path, "depends_on", j],
        });
      }
    }
  }
}
