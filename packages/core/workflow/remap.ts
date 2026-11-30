/** Tickets whose state was removed by a workflow change (§6.4). */
import type { InboxKind } from "../model/inbox.ts";
import type { State, Workflow } from "../model/workflow.ts";

/** A ticket's key and current state, as in its front matter. */
export interface TicketStatus {
  key: string;
  status: string;
}

export interface StateMove {
  /** The inbox item that explains the move (§3.1). */
  kind: Extract<InboxKind, "state_removed">;
  key: string;
  from: string;
  to: string;
  /** Why the ticket moved, for the inbox item that explains it. */
  reason: string;
}

/** The first state, in workflow order, whose category is `todo`. */
export function firstTodoState(workflow: Pick<Workflow, "states">): State | undefined {
  return workflow.states.find((state) => state.category === "todo");
}

/**
 * The moves for tickets whose state no longer exists in `workflow`: each goes to
 * the first `todo` state. Tickets in existing states are left out. Throws if the
 * workflow has no `todo` state, which a validated workflow always has.
 */
export function remapTickets(
  tickets: readonly TicketStatus[],
  workflow: Pick<Workflow, "states">,
): StateMove[] {
  const ids = new Set(workflow.states.map((state) => state.id));
  const orphans = tickets.filter((ticket) => !ids.has(ticket.status));
  if (orphans.length === 0) return [];
  const target = firstTodoState(workflow);
  if (!target) throw new Error("the workflow has no todo state");
  return orphans.map((ticket) => ({
    kind: "state_removed" as const,
    key: ticket.key,
    from: ticket.status,
    to: target.id,
    reason: `state ${ticket.status} no longer exists in the workflow; moved to ${target.id}`,
  }));
}
