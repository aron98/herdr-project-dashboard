/**
 * `GET /v1/projects/:slug/board` (§3.1 Level 2): columns, swimlanes and cards
 * in display order.
 *
 * - Columns are the workflow's states in order, without `hidden_on_board`
 *   ones.
 * - Cards are leaf tickets (§2). Lanes are their parents, in key order, then
 *   "No parent" (`parent: null`) for leaf tickets without one. A lane's
 *   progress counts its leaf tickets, hidden ones included, as the pulse does.
 * - Inside each cell, cards are in dispatch order (§7.2): each column is
 *   ordered once over the whole project, and each lane keeps that order.
 */
import {
  type Board,
  type Card,
  type CardState,
  type Column,
  cardPr,
  dispatchOrder,
  dueTime,
  extractAcceptanceCriteria,
  isRunInProgress,
  type Lane,
  leafTickets,
  NODE_LABEL_PREFIX,
  notBeforePassed,
  type Project,
  progress,
  type Run,
  type StateCategory,
  type Ticket,
  unfinishedDependencies,
} from "@herdr-board/core";
import { isNodeNoticeReason } from "../dispatch/placement.ts";
import type { Store } from "../store/store.ts";
import { fullSync, issueUrl, linkedNumber } from "../sync/linked.ts";
import { prContext } from "./pr.ts";

export function board(store: Store, project: Project, now: Date): Board {
  const { workflow } = project;
  const tickets = store.tickets(project.slug);
  const byKey = new Map(tickets.map((t) => [t.key, t]));
  const categories = new Map(workflow.states.map((s) => [s.id, s.category]));
  const isDone = (t: Ticket) => categories.get(t.status) === "done";
  const runs = latestRunsInProgress(store.runs().filter((r) => r.project === project.slug));
  const nodeWarnings = nodeWarningsOf(store, project.slug, byKey);

  const columns: Column[] = workflow.states
    .filter((s) => !s.hidden_on_board)
    .map((s) => ({
      id: s.id,
      name: s.name,
      category: s.category,
      collapsed: s.collapsed ?? false,
    }));

  const leaves = leafTickets(tickets);
  const laneKeys = [...new Set(leaves.map((t) => t.parent ?? null))];
  const order = (a: string | null, b: string | null) => {
    if (a === null) return b === null ? 0 : 1;
    if (b === null) return -1;
    return compareTicketKeys(a, b);
  };
  laneKeys.sort(order);
  const lanes = new Map<string | null, Lane>();
  for (const key of laneKeys) {
    const parent = key === null ? undefined : byKey.get(key);
    const cells: Record<string, Card[]> = {};
    for (const c of columns) cells[c.id] = [];
    lanes.set(key, {
      parent: key,
      title: parent?.title ?? null,
      type: parent?.type ?? null,
      status: parent?.status ?? null,
      progress: progress(
        leaves.filter((t) => (t.parent ?? null) === key),
        workflow,
      ),
      cells,
    });
  }

  const merging = new Set(
    workflow.states
      .filter((s) => (s.on_enter ?? []).some((e) => e.effect === "integrate"))
      .map((s) => s.id),
  );
  for (const column of columns) {
    const context = prContext(store, project, column.id);
    const inColumn = leaves.filter((t) => t.status === column.id);
    for (const ticket of dispatchOrder(inColumn, tickets, isDone)) {
      const waiting = unfinishedDependencies(ticket, tickets, isDone);
      const run = runs.get(ticket.key);
      const state = cardState(
        column.category,
        merging.has(column.id),
        waiting.length > 0,
        run,
        ticket,
        now,
      );
      const node = (ticket.labels ?? []).find((l) => l.startsWith(NODE_LABEL_PREFIX));
      lanes.get(ticket.parent ?? null)?.cells[column.id]?.push({
        key: ticket.key,
        title: ticket.title,
        type: ticket.type,
        status: ticket.status,
        state,
        dimmed: state === "blocked",
        priority: ticket.priority ?? null,
        labels: ticket.labels ?? [],
        node: node === undefined ? null : node.slice(NODE_LABEL_PREFIX.length),
        risk: ticket.risk ?? null,
        not_before: ticket.not_before ?? null,
        due: ticket.due ?? null,
        deferred: !notBeforePassed(ticket.not_before, now),
        overdue: overdue(ticket.due, now),
        depends_on: ticket.depends_on ?? [],
        waiting_for: waiting,
        no_criteria: extractAcceptanceCriteria(ticket.body) === null,
        run: run?.id ?? null,
        node_warning: nodeWarnings.get(ticket.key) ?? null,
        pr: cardPr(store.prs?.get(project.slug, ticket.key), context),
        issue: cardIssue(store, project, ticket),
      });
    }
  }
  const paused = store.pauseOf(project.slug);
  return {
    project: project.slug,
    columns,
    lanes: [...lanes.values()],
    ...(paused ? { paused } : {}),
  };
}

/** The issue a linked project's ticket is mirrored as (§14), for its card's badge. */
function cardIssue(store: Store, project: Project, ticket: Ticket): Card["issue"] {
  if (project.sync === undefined) return null;
  const { repo } = fullSync(project);
  const number = linkedNumber(ticket, repo);
  if (number === undefined) return null;
  const waiting = store.ticketSync?.(project.slug, ticket.key)?.conflicts ?? [];
  return { number, url: issueUrl(repo, number), conflict: waiting.length > 0 };
}

function cardState(
  category: StateCategory,
  integrates: boolean,
  depsOpen: boolean,
  run: Run | undefined,
  ticket: Ticket,
  now: Date,
): CardState {
  if (category === "done") return "done";
  if (category === "cancelled") return "cancelled";
  if (run?.state === "blocked") return "blocked";
  if (depsOpen && (category === "todo" || category === "active")) return "blocked";
  if (run) return "working";
  if (category === "todo" && !notBeforePassed(ticket.not_before, now)) return "deferred";
  if (category === "review") return integrates ? "merging" : "review";
  return "ready";
}

/** Whether `due` has passed; a date alone is due from midnight in the host's time zone (D39). */
function overdue(due: string | null | undefined, now: Date): boolean {
  if (due == null) return false;
  const at = dueTime(due);
  return at !== null && at <= now.getTime();
}

/**
 * The notices about a ticket's node (§7.3) still open, by ticket: "node
 * unreachable", "node not ready", or one naming a capability no node that
 * can take the ticket has, raised in the state the ticket is still in. The
 * dispatcher drops them when a node can take the ticket again.
 */
export function nodeWarningsOf(
  store: Store,
  project: string,
  byKey: ReadonlyMap<string, Ticket>,
): Map<string, string> {
  const result = new Map<string, string>();
  for (const notice of store.inbox().notices ?? []) {
    if (notice.kind !== "agent_stopped" || !isNodeNoticeReason(notice.reason)) continue;
    if (notice.ticket === null || notice.project !== project) continue;
    if (notice.status !== byKey.get(notice.ticket)?.status) continue;
    result.set(notice.ticket, notice.reason ?? "");
  }
  return result;
}

/** Each ticket's latest run that is still in progress. */
function latestRunsInProgress(runs: readonly Run[]): Map<string, Run> {
  const result = new Map<string, Run>();
  for (const run of runs) {
    if (run.ticket === null || !isRunInProgress(run)) continue;
    const seen = result.get(run.ticket);
    if (!seen || Date.parse(run.started_at) >= Date.parse(seen.started_at)) {
      result.set(run.ticket, run);
    }
  }
  return result;
}

/** Ticket keys by prefix, then number, so `A-9` comes before `A-10`. */
export function compareTicketKeys(a: string, b: string): number {
  const [pa, na] = splitKey(a);
  const [pb, nb] = splitKey(b);
  if (pa !== pb) return pa < pb ? -1 : 1;
  return na - nb || (a < b ? -1 : a > b ? 1 : 0);
}

function splitKey(key: string): [string, number] {
  const dash = key.lastIndexOf("-");
  const n = Number(key.slice(dash + 1));
  return dash < 0 || !Number.isInteger(n) ? [key, 0] : [key.slice(0, dash), n];
}
