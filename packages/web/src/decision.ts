/**
 * What the web Ticket page says after a decision (§8.4). Request changes
 * leads to a rework run only when the dispatcher can start one: never for a
 * ticket set to `agent: never`, and otherwise only while the ticket is in an
 * `active` state and its node is reachable and has room (§8.4, §7). So the
 * answer says the dispatcher starts one when it can, and promises no more.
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
      : `${done}. The dispatcher starts a rework run when it can.`;
  return { text, error: false };
}

/** The question before Cancel ticket: in the default workflow there is no way back. */
export const CANCEL_QUESTION =
  "Cancel this ticket? A cancelled ticket may have no way back, and its worktree is cleaned up.";
