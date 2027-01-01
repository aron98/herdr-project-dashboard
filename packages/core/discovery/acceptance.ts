/** Whether a ticket waits for the person's acceptance (§14.7). Without zod: the views get it too. */

/**
 * Whether a ticket was made of an issue someone outside `[sync] people` wrote
 * and the person hasn't accepted it. Until then no agent runs it or reads its
 * body (§14.7). It goes by what the ticket records, never by its state, which
 * `--into`, the sync and a workflow change set too.
 */
export function awaitsAcceptance(ticket: { from_outside?: unknown }): boolean {
  return ticket.from_outside === "waiting" || ticket.from_outside === "unknown";
}

/** Why a ticket that {@link awaitsAcceptance} has no run. */
export const ACCEPTANCE_WAIT =
  "someone outside [sync] people wrote it on GitHub: read it, then move it or accept it";
