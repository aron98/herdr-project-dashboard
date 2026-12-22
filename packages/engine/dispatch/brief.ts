/** `.board/ticket.md` from the store (§7.5). */
import {
  latestDecision,
  latestFixRequest,
  latestReview,
  type Project,
  pendingFix,
  requestedChanges,
  type Ticket,
  ticketBrief,
} from "@herdr-board/core";
import type { Store } from "../store/store.ts";
import { ticketBranch } from "./checkout.ts";

/**
 * The brief for a ticket: the ticket, its dependencies' titles, its latest
 * review, the person's comment from "Request changes" (§8.4) when no
 * review came after it and no implementation run has submitted since, the
 * pull request's fix request (§8.5) while it is newer than the latest
 * review and decision, and a hand-off's note (§7.11).
 */
export function briefFor(
  store: Store,
  project: Project,
  ticket: Ticket,
  /** The hand-off note of a run that took over after a usage limit (§7.11). */
  handoff?: string,
): string {
  const review = latestReview(store.reviews(project.slug), ticket.key) ?? null;
  const decision = latestDecision(store.decisions(project.slug), ticket.key);
  const comment = requestedChanges(ticket.key, review, decision, store.runs());
  const fix = pendingFix(
    ticket.key,
    review,
    decision,
    latestFixRequest(store.fixRequests(project.slug), ticket.key),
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
    ...(comment ? { comment } : {}),
    ...(handoff ? { handoff } : {}),
    ...(fix ? { fix } : {}),
  });
}
