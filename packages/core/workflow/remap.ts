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
 * Where the tickets of removed states go, chosen when the states were deleted
 * in the workflow editor (§3.1): removed state id → state id of the new
 * workflow.
 */
export type ChosenMoves = Readonly<Record<string, string>>;

/**
 * The moves for tickets whose state no longer exists in `workflow`: each goes
 * where `chosen` says for its state when that is a state of `workflow`, else to
 * the first `todo` state. Tickets in existing states are left out. Throws if
 * a ticket needs the first `todo` state and the workflow has none, which a
 * validated workflow always has.
 */
export function remapTickets(
  tickets: readonly TicketStatus[],
  workflow: Pick<Workflow, "states">,
  chosen: ChosenMoves = {},
): StateMove[] {
  const ids = new Set(workflow.states.map((state) => state.id));
  const orphans = tickets.filter((ticket) => !ids.has(ticket.status));
  if (orphans.length === 0) return [];
  const first = firstTodoState(workflow);
  return orphans.map((ticket) => {
    const picked = Object.hasOwn(chosen, ticket.status) ? chosen[ticket.status] : undefined;
    const to = picked !== undefined && ids.has(picked) ? picked : first?.id;
    if (to === undefined) throw new Error("the workflow has no todo state");
    return {
      kind: "state_removed" as const,
      key: ticket.key,
      from: ticket.status,
      to,
      reason: `state ${ticket.status} no longer exists in the workflow; moved to ${to}`,
    };
  });
}

/**
 * Problems with the moves chosen for a workflow `PUT` (§13.3): each must name
 * a state `workflow` no longer has, and a state it has to move to. Dotted
 * paths under `moves`.
 */
export function checkChosenMoves(
  chosen: ChosenMoves,
  workflow: Pick<Workflow, "states">,
): { path: string; message: string }[] {
  const ids = new Set(workflow.states.map((state) => state.id));
  const problems: { path: string; message: string }[] = [];
  for (const [from, to] of Object.entries(chosen)) {
    if (ids.has(from)) {
      problems.push({ path: `moves.${from}`, message: `state ${from} still exists` });
    } else if (typeof to !== "string" || !ids.has(to)) {
      problems.push({
        path: `moves.${from}`,
        message: `tickets of ${from} can't go to ${String(to)}: it isn't a state of the workflow`,
      });
    }
  }
  return problems;
}
