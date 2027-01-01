/**
 * Ticket views (§13.3): search within a project, one ticket with its
 * dependencies, and the transitions the person may take now.
 */
import {
  type AcceptanceCriterion,
  allowedTransitions,
  type Decision,
  extractAcceptanceCriteria,
  type FixRequest,
  type ListedReview,
  type Project,
  type TargetCheck,
  TICKET_TYPES,
  type Ticket,
  type TicketPermissionsView,
  type TicketPr,
  type TicketType,
  type TransitionContext,
  ticketPr,
} from "@herdr-board/core";
import { integrationFacts } from "../forge/integration.ts";
import type { Store } from "../store/store.ts";
import { compareTicketKeys, nodeWarningsOf } from "./board.ts";
import { ticketPermissions } from "./elevation.ts";
import { prContext } from "./pr.ts";
import { effectiveSettings } from "./settings.ts";

/** A ticket's front matter, without the body: one search result. */
export type TicketSummary = Omit<Ticket, "body">;

export interface TicketQuery {
  /** Any of these states; all when empty. */
  status: string[];
  /** Any of these types; all when empty. */
  type: TicketType[];
  /** Words that must all appear, ignoring case, in the key, title, labels or body. */
  q: string;
}

/** Which of `values` aren't ticket types. */
export function unknownTypes(values: readonly string[]): string[] {
  return values.filter((v) => !(TICKET_TYPES as readonly string[]).includes(v));
}

/** The project's tickets that match `query`, in key order. */
export function searchTickets(store: Store, project: Project, query: TicketQuery): TicketSummary[] {
  const words = query.q
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== "");
  return store
    .tickets(project.slug)
    .filter((t) => query.status.length === 0 || query.status.includes(t.status))
    .filter((t) => query.type.length === 0 || query.type.includes(t.type))
    .filter((t) => {
      if (words.length === 0) return true;
      const text = [t.key, t.title, ...(t.labels ?? []), t.body].join("\n").toLowerCase();
      return words.every((w) => text.includes(w));
    })
    .sort((a, b) => compareTicketKeys(a.key, b.key))
    .map(summary);
}

function summary(ticket: Ticket): TicketSummary {
  const { body: _, ...rest } = ticket;
  return rest;
}

/** Another ticket as the dependencies tab shows it (§3.1 Ticket dialog). */
export interface Related {
  key: string;
  /** `null` for a key that names no loaded ticket; it counts as not done (D37). */
  title: string | null;
  status: string | null;
  done: boolean;
}

export interface TicketDetail {
  project: string;
  ticket: Ticket;
  /** When it entered its current state, from its history; `null` if unknown (§11). */
  entered_at: string | null;
  /** The acceptance-criteria checklist; `null` without the section (§5.2). */
  criteria: AcceptanceCriterion[] | null;
  /** What it depends on, in `depends_on` order. */
  dependencies: Related[];
  /** What depends on it directly, in key order. */
  dependents: Related[];
  /** Its children (tickets naming it as `parent`), in key order. */
  children: Related[];
  /** Its review rounds (§5.4), oldest first (the Review tab shows the latest first). */
  reviews: ListedReview[];
  /** The person's decisions in human review (§8.4), oldest first. */
  decisions: Decision[];
  /** The fix requests from its pull request (§5.4, §8.5), oldest first. */
  fixes: FixRequest[];
  /**
   * Why its run waits for a node (§7.3), as its open notice says ("node
   * unreachable", or the capability no node that can take it has); `null`
   * when nothing holds it back.
   */
  node_warning: string | null;
  /** The permission sets it asks for, each pre-approved, approved or needing sign-off (§7.12). */
  permissions: TicketPermissionsView;
  /** Its pull request as the engine last saw it (§8.5), or `null`. */
  pr: TicketPr | null;
}

export function ticketDetail(store: Store, project: Project, ticket: Ticket): TicketDetail {
  const tickets = store.tickets(project.slug);
  const byKey = new Map(tickets.map((t) => [t.key, t]));
  const done = new Set(
    project.workflow.states.filter((s) => s.category === "done").map((s) => s.id),
  );
  const related = (key: string): Related => {
    const t = byKey.get(key);
    return {
      key,
      title: t?.title ?? null,
      status: t?.status ?? null,
      done: t !== undefined && done.has(t.status),
    };
  };
  const byKeyOrder = (list: Ticket[]) =>
    list
      .map((t) => t.key)
      .sort(compareTicketKeys)
      .map(related);
  return {
    project: project.slug,
    ticket,
    entered_at: store.enteredAt(project.slug, ticket.key) ?? null,
    criteria: extractAcceptanceCriteria(ticket.body),
    dependencies: (ticket.depends_on ?? []).map(related),
    dependents: byKeyOrder(tickets.filter((t) => (t.depends_on ?? []).includes(ticket.key))),
    children: byKeyOrder(tickets.filter((t) => t.parent === ticket.key)),
    reviews: listedReviews(store, project.slug, ticket.key),
    decisions: store.decisions(project.slug).filter((d) => d.ticket === ticket.key),
    fixes: store.fixRequests(project.slug).filter((f) => f.ticket === ticket.key),
    node_warning: nodeWarningsOf(store, project.slug, byKey).get(ticket.key) ?? null,
    permissions: ticketPermissions(store, project, ticket),
    pr: ticketPr(
      store.prs?.get(project.slug, ticket.key),
      prContext(store, project, ticket.status),
      prError(store, project.slug, ticket.key),
    ),
  };
}

/** The ticket's review rounds, each with its review's address on the forge once posted (§8.5). */
function listedReviews(store: Store, project: string, key: string): ListedReview[] {
  const urls = store.prs?.get(project, key)?.review_urls ?? {};
  return store
    .reviews(project)
    .filter((r) => r.ticket === key)
    .map((r) => {
      const url = urls[r.round];
      return url === undefined ? r : { ...r, url };
    });
}

/** The reason of the ticket's open `pr_failed` item: the step on its pull request that fails (§8.5). */
function prError(store: Store, project: string, key: string): string | null {
  const notice = (store.inbox().notices ?? []).find(
    (n) => n.kind === "pr_failed" && n.project === project && n.ticket === key,
  );
  return notice?.reason ?? null;
}

export interface Transitions {
  ticket: string;
  status: string;
  /** Every other state, in workflow order: allowed, or why not. */
  transitions: TargetCheck[];
}

/**
 * The person's transitions from the ticket's state (§13.3, used while
 * dragging). `capacity` is the `capacity` guard's answer for the project
 * (§7.4).
 */
export function ticketTransitions(
  store: Store,
  project: Project,
  ticket: Ticket,
  capacity: true | string,
  now: Date,
): Transitions {
  return {
    ticket: ticket.key,
    status: ticket.status,
    transitions: allowedTransitions(
      ticket,
      { type: "human" },
      transitionContext(store, project, ticket, capacity, now),
    ),
  };
}

/**
 * What the guards need to know about a ticket's project now (§6.3), for the
 * person's transitions: `capacity` is the `capacity` guard's answer (§7.4).
 * The person acts outside any run, so there is no submission.
 */
export function transitionContext(
  store: Store,
  project: Project,
  ticket: Pick<Ticket, "key">,
  capacity: true | string,
  now: Date,
): TransitionContext {
  const settings = effectiveSettings(store, project);
  const reviews = store.reviews(project.slug).filter((r) => r.ticket === ticket.key);
  const review = reviews.reduce<(typeof reviews)[number] | undefined>(
    (latest, r) => (latest === undefined || r.round > latest.round ? r : latest),
    undefined,
  );
  return {
    workflow: project.workflow,
    now,
    statusOf: (key) => store.ticket(project.slug, key)?.status,
    capacity,
    submission: null,
    review: review ?? null,
    maxRounds: settings.maxRounds,
    humanReview: settings.humanReview,
    integration: integrationFacts(store, project, ticket),
  };
}
