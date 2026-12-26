/**
 * The rules of a ticket's fields (§5.2) for a write, by the person or from
 * GitHub (§14.5): the schema, and what its parent, children and blockers allow.
 */
import {
  checkDependsOn,
  isValidParentType,
  type Project,
  type Ticket,
  TicketSchema,
  type TicketType,
} from "@herdr-board/core";
import type { Store, WriteProblem } from "../store/store.ts";
import { type ApiError, badRequest } from "./errors.ts";

export function invalid(
  code: string,
  message: string,
  problems: readonly WriteProblem[],
): ApiError {
  return badRequest(code, message, { problems });
}

/**
 * Validates a new or changed ticket (§5.2): its fields, its parent (a loaded
 * ticket of a higher type), its children's types after a type change, and
 * that `depends_on` creates no cycle. Returns it as a {@link Ticket}.
 */
export function checkTicket(
  store: Store,
  project: Project,
  candidate: Record<string, unknown>,
  previous: Ticket | undefined,
): Ticket {
  const parsed = TicketSchema.safeParse(candidate);
  if (!parsed.success) {
    throw invalid(
      "invalid_ticket",
      "the ticket is invalid",
      parsed.error.issues.map((issue) => ({
        ...(issue.path.length > 0 ? { field: issue.path.map(String).join(".") } : {}),
        message: issue.message,
      })),
    );
  }
  const ticket = parsed.data;
  const tickets = store.tickets(project.slug);
  const problems: WriteProblem[] = [];
  if (ticket.parent != null && ticket.parent !== previous?.parent) {
    const parent = tickets.find((t) => t.key === ticket.parent);
    if (!parent) {
      problems.push({ field: "parent", message: `no ticket ${ticket.parent} in ${project.slug}` });
    } else if (!isValidParentType(ticket.type, parent.type)) {
      problems.push({
        field: "parent",
        message: `a ${ticket.type} can't have a ${parent.type} as its parent`,
      });
    }
  } else if (ticket.parent != null && ticket.type !== previous?.type) {
    const parent = tickets.find((t) => t.key === ticket.parent);
    if (parent && !isValidParentType(ticket.type, parent.type)) {
      problems.push({
        field: "type",
        message: `a ${ticket.type} can't have a ${parent.type} as its parent`,
      });
    }
  }
  if (previous && ticket.type !== previous.type) {
    const wrong = tickets.filter(
      (t) => t.parent === ticket.key && !isValidParentType(t.type, ticket.type as TicketType),
    );
    if (wrong.length > 0) {
      problems.push({
        field: "type",
        message: `a ${ticket.type} can't be the parent of ${wrong.map((t) => t.key).join(", ")}`,
      });
    }
  }
  const deps = ticket.depends_on ?? [];
  if (deps.join("\n") !== (previous?.depends_on ?? []).join("\n")) {
    const cycle = checkDependsOn(tickets, ticket.key, deps);
    if (!cycle.ok) problems.push({ field: "depends_on", message: cycle.reason });
  }
  if (problems.length > 0) throw invalid("invalid_ticket", "the ticket is invalid", problems);
  return ticket;
}
