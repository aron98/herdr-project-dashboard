/** Ticket file (§5.2) and its model (§5.3). */
import { z } from "zod";
import {
  CapabilitySchema,
  DateOrDateTimeSchema,
  DateTimeSchema,
  IdSchema,
  NonBlankStringSchema,
  PrioritySchema,
  RepoNameSchema,
  RiskSchema,
  TicketKeySchema,
  type TicketType,
  TicketTypeSchema,
  uniqueItems,
} from "./common.ts";
import { PermissionRequestsSchema } from "./permissions.ts";
import { AGENT_POLICIES } from "./values.ts";

export { AGENT_POLICIES };
export const AgentPolicySchema = z.enum(AGENT_POLICIES);
export type AgentPolicy = z.infer<typeof AgentPolicySchema>;

/** The label prefix reserved for choosing a node (§7.3). */
export const NODE_LABEL_PREFIX = "node:";

/** The label prefix for a capability the ticket's runs need on their node (§7.3). */
export const NEEDS_LABEL_PREFIX = "needs:";

export const LabelSchema = z
  .string()
  .min(1)
  .refine(
    (label) =>
      !label.startsWith(NODE_LABEL_PREFIX) ||
      IdSchema.safeParse(label.slice(NODE_LABEL_PREFIX.length)).success,
    {
      message: "a node: label must name a node, like node:gpu-box",
    },
  )
  .refine(
    (label) =>
      !label.startsWith(NEEDS_LABEL_PREFIX) ||
      CapabilitySchema.safeParse(label.slice(NEEDS_LABEL_PREFIX.length)).success,
    {
      message: "a needs: label must name a capability, like needs:company-vpn",
    },
  );

/**
 * The issue a ticket of a linked project is mirrored as (§5.2, §14): set and
 * removed by the issue sync; `null` or absent for a local ticket.
 */
export const ExternalRefSchema = z.looseObject({
  /** The issue adapter (§14.8); `github` is the only one. */
  adapter: z.string().min(1),
  repo: RepoNameSchema,
  number: z.int().positive(),
  url: z.url().optional(),
});
export type ExternalRef = z.infer<typeof ExternalRefSchema>;

/**
 * What a ticket made of an outsider's issue records (§5.2, §14.7): it is
 * `waiting` for the person, or they `accepted` it. `unknown` is a ticket
 * imported before this was recorded: it waits too, until the sync has read
 * whose text it is.
 */
export const FROM_OUTSIDE = ["waiting", "accepted", "unknown"] as const;
export const FromOutsideSchema = z.enum(FROM_OUTSIDE);
export type FromOutside = z.infer<typeof FromOutsideSchema>;

/** Which ticket types may be the parent of each type (§5.2). */
export const PARENT_TYPES: Readonly<Record<TicketType, readonly TicketType[]>> = {
  epic: [],
  story: ["epic"],
  task: ["story", "epic"],
  bug: ["story", "epic"],
};

export function isValidParentType(child: TicketType, parent: TicketType): boolean {
  return PARENT_TYPES[child].includes(parent);
}

/** The ticket fields that a schedule template (§5.5) and a ticket share. */
export const ticketFieldShape = {
  type: TicketTypeSchema,
  title: NonBlankStringSchema,
  parent: TicketKeySchema.nullish(),
  depends_on: z.array(TicketKeySchema).optional(),
  labels: z.array(LabelSchema).optional(),
  priority: PrioritySchema.optional(),
  risk: RiskSchema.nullish(),
  agent: AgentPolicySchema.optional(),
  not_before: DateOrDateTimeSchema.nullish(),
  due: DateOrDateTimeSchema.nullish(),
  external: ExternalRefSchema.nullish(),
};

/** Rules shared by tickets and schedule templates. */
export function checkTicketFields(
  ticket: {
    type: TicketType;
    parent?: string | null | undefined;
    depends_on?: readonly string[] | undefined;
    labels?: readonly string[] | undefined;
  },
  ctx: z.RefinementCtx,
) {
  if (ticket.type === "epic" && ticket.parent != null) {
    ctx.addIssue({ code: "custom", message: "an epic has no parent", path: ["parent"] });
  }
  if (ticket.depends_on) uniqueItems(ticket.depends_on, ctx, ["depends_on"]);
  if (ticket.labels) uniqueItems(ticket.labels, ctx, ["labels"]);
}

/**
 * The front matter of a ticket file. Unknown fields are kept (§5.2).
 *
 * Rules that need other tickets are not checked here: the parent's type
 * ({@link isValidParentType}) and cycles in `depends_on` (the dependency graph).
 */
const ticketFrontMatterObject = z.looseObject({
  key: TicketKeySchema,
  status: IdSchema,
  ...ticketFieldShape,
  schedule: IdSchema.nullish(),
  discovered_from: TicketKeySchema.nullish(),
  /** The permission sets its runs ask for, with who asked (§5.2, §7.12). */
  permissions: PermissionRequestsSchema.optional(),
  /**
   * Made of an issue whose text someone outside `[sync] people` wrote, and
   * whether the person has accepted it: until then no run reads its body
   * (§14.7).
   */
  from_outside: FromOutsideSchema.optional(),
  created: DateTimeSchema,
  updated: DateTimeSchema,
});

function checkTicket(ticket: z.infer<typeof ticketFrontMatterObject>, ctx: z.RefinementCtx) {
  checkTicketFields(ticket, ctx);
  if (ticket.parent === ticket.key) {
    ctx.addIssue({ code: "custom", message: "a ticket can't be its own parent", path: ["parent"] });
  }
  for (const [i, dep] of (ticket.depends_on ?? []).entries()) {
    if (dep === ticket.key) {
      ctx.addIssue({
        code: "custom",
        message: "a ticket can't depend on itself",
        path: ["depends_on", i],
      });
    }
  }
}

export const TicketFrontMatterSchema = ticketFrontMatterObject.superRefine(checkTicket);
export type TicketFrontMatter = z.infer<typeof TicketFrontMatterSchema>;

/** The heading the reviewer checks against (§5.2, §8). */
export const ACCEPTANCE_CRITERIA_HEADING = "## Acceptance criteria";

/** A ticket: its front matter and its markdown body. */
export const TicketSchema = ticketFrontMatterObject
  .extend({ body: z.string() })
  .superRefine(checkTicket);
export type Ticket = z.infer<typeof TicketSchema>;
