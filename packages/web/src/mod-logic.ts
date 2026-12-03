/**
 * The ticket mod's rules, shared with the web board (§3.4: the Ticket and
 * Draft pages match the ticket mod and its draft view). The mod keeps them
 * in plain modules without the app (`mods/board-ticket/ticket.js`,
 * `draft.js`), so the page imports them, with the types of the mods'
 * generated contract they are written against, rather than copying them.
 */

export * from "../../../mods/board-ticket/draft.js";
export type {
  Decision,
  Draft,
  DraftTicket,
  Review,
  Run,
  Ticket,
} from "../../../mods/board-ticket/lib/contract.js";
export * from "../../../mods/board-ticket/ticket.js";
