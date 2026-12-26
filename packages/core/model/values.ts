/**
 * The model's fixed values that code without zod needs too: the ticket
 * dialog's rules (`../ticket-dialog`) are bundled into a mod, and importing
 * them from the schema modules would bundle zod with them. The schema
 * modules re-export them (`common.ts`, `ticket.ts`, `review.ts`).
 */

export const TICKET_TYPES = ["epic", "story", "task", "bug"] as const;

export const RISKS = ["low", "med", "high"] as const;

/** The priority of a ticket that sets none. */
export const DEFAULT_PRIORITY: number = 3;

export const AGENT_POLICIES = ["auto", "never"] as const;

export const SEVERITIES = ["blocker", "major", "minor", "nit"] as const;

/** The label prefix reserved for choosing a node (§7.3). */
export const NODE_LABEL_PREFIX = "node:";
