/** Ticket files (§5.2): `tickets/<KEY>.md`. */
import { type Ticket, TicketSchema } from "../model/index.ts";
import {
  type FieldOrder,
  type FileResult,
  parseFrontMatterFile,
  serialiseFrontMatterFile,
} from "./front-matter.ts";

/** The ticket fields a ticket and a schedule template share, in the order they are written. */
export const TICKET_FIELD_ORDER = [
  "type",
  "title",
  "parent",
  "depends_on",
  "labels",
  "priority",
  "risk",
  "agent",
  "not_before",
  "due",
] as const;

/** The order of a ticket's front matter, as in §5.2. Unknown fields follow. */
export const TICKET_FRONT_MATTER_ORDER: FieldOrder = {
  fields: [
    "key",
    "type",
    "title",
    "status",
    ...TICKET_FIELD_ORDER.slice(2),
    "schedule",
    "discovered_from",
    "permissions",
    "external",
    "from_outside",
    "created",
    "updated",
  ],
};

/** Parses and validates a ticket file. Rules that need other tickets are checked elsewhere. */
export function parseTicket(text: string): FileResult<Ticket> {
  return parseFrontMatterFile(text, TicketSchema);
}

/**
 * Writes a ticket file. Pass the file's current text as `previous` to keep its
 * comments and layout; unknown fields and the body are written as they are.
 */
export function serialiseTicket(ticket: Ticket, previous?: string): string {
  const { body, ...fields } = ticket;
  return serialiseFrontMatterFile(fields, body, TICKET_FRONT_MATTER_ORDER, previous);
}
