/**
 * What the web Ticket page says after a decision (§8.4). Request changes
 * starts a rework run only when the dispatcher can start one: never for a
 * ticket set to `agent: never`, and otherwise once a node has room (§8.4,
 * §7). So the answer doesn't promise a run that won't come.
 */
import { type DecisionKind, decisionMessage } from "@herdr-board/core/ticket-dialog";

/** The part of the ticket the engine sends back with a decision. */
export interface DecidedTicket {
  status?: string;
  agent?: string;
}

export function decisionNote(
  kind: DecisionKind,
  ticket: DecidedTicket | null | undefined,
): { text: string; error: boolean } {
  const status = ticket?.status ?? "";
  if (kind !== "changes") return decisionMessage(kind, null, status);
  const done = status === "" ? "Changes requested" : `Changes requested (now ${status})`;
  const text =
    ticket?.agent === "never"
      ? `${done}. No rework run starts: the ticket is set to agent: never.`
      : `${done}. A rework run starts when a node has room.`;
  return { text, error: false };
}

/** The question before Cancel ticket: in the default workflow there is no way back. */
export const CANCEL_QUESTION =
  "Cancel this ticket? A cancelled ticket may have no way back, and its worktree is cleaned up.";
