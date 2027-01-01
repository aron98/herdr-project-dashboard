/**
 * Whether agents go on with a ticket's work by themselves (§7.8): the one
 * check shared by all that starts a run for a ticket already in progress: a
 * rework run (§8.3), a hand-off (§7.11) and the run after a request for
 * permission sets (§7.12).
 */
import type { Ticket } from "../model/ticket.ts";
import type { StateCategory } from "../model/workflow.ts";

/**
 * Whether a ticket in a state of `category` is one agents go on with: an
 * `active` one that isn't `agent: never`, which a take over sets too. The
 * person's own restart doesn't ask this.
 */
export function agentsGoOn(
  ticket: Partial<Pick<Ticket, "agent">>,
  category: StateCategory | undefined,
): boolean {
  return category === "active" && ticket.agent !== "never";
}
