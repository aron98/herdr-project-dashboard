/** `.board/ticket.md` from the store (§7.5). */
import { type Project, type Ticket, ticketBrief } from "@herdr-board/core";
import type { Store } from "../store/store.ts";
import { ticketBranch } from "./checkout.ts";

/** The brief for a ticket: the ticket, its dependencies' titles and its latest review. */
export function briefFor(store: Store, project: Project, ticket: Ticket): string {
  const review = store
    .reviews(project.slug)
    .filter((r) => r.ticket === ticket.key)
    .reduce<ReturnType<Store["reviews"]>[number] | null>(
      (latest, r) => (latest === null || r.round > latest.round ? r : latest),
      null,
    );
  return ticketBrief({
    ticket,
    project: { slug: project.slug, name: project.name },
    branch: ticketBranch(ticket.key),
    dependencies: (ticket.depends_on ?? []).map((key) => {
      const dep = store.ticket(project.slug, key);
      return { key, title: dep?.title ?? null, status: dep?.status ?? null };
    }),
    review,
  });
}
