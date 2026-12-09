/**
 * The web Ticket page's decision helpers (§8.4). The line after a decision
 * is core's `decisionMessage`, shared with the ticket mod.
 */

/** The part of the ticket the engine sends back with a decision. */
export interface DecidedTicket {
  status?: string;
  agent?: string;
}

/** The question before Cancel ticket: in the default workflow there is no way back. */
export const CANCEL_QUESTION =
  "Cancel this ticket? A cancelled ticket may have no way back, and its worktree is cleaned up.";
