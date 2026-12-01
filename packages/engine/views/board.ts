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
  dispatchOrder,
  extractAcceptanceCriteria,
  isRunInProgress,
  leafTickets,
  NODE_LABEL_PREFIX,
  notBeforePassed,
  type Progress,
  type Project,
  progress,
  type Run,
  type StateCategory,
  type Ticket,
  unfinishedDependencies,
} from "@herdr-board/core";
import type { Store } from "../store/store.ts";

/**
 * What a card's glyph shows (§3.1 Level 2), most important first: `done`
 * (✓) or `cancelled` for closed states; `blocked` (⛔) for a blocked run, or
 * for a ticket in a `todo` or `active` state whose dependencies aren't done;
 * `working` (●) for a run in progress; `deferred` (⏲) for a `todo` ticket
 * whose `not_before` hasn't passed; `review` (◐) in a `review` state; `ready`
 * (◌) otherwise.
 */
export type CardState =
  | "ready"
  | "working"
  | "blocked"
  | "review"
  | "deferred"
  | "done"
  | "cancelled";

export interface Card {
  key: string;
  title: string;
  type: Ticket["type"];
  status: string;
  state: CardState;
  /** Blocked cards are dimmed. */
  dimmed: boolean;
  priority: number | null;
  labels: string[];
  /** The `node:<name>` label's name, if any (§7.3). */
  node: string | null;
  risk: Ticket["risk"] | null;
  not_before: string | null;
  due: string | null;
  depends_on: string[];
  /** Dependencies that aren't done (D37), for highlighting and the ⛔ reason. */
  waiting_for: string[];
  /** Whether the body has no `## Acceptance criteria` section: a warning badge (§5.2). */
  no_criteria: boolean;
  /** The id of the ticket's run in progress, if any (for "go to agent", §7.10). */
  run: string | null;
}

export interface Column {
  id: string;
  name: string;
  category: StateCategory;
  collapsed: boolean;
}

export interface Lane {
  /** The parent's key, or `null` for the "No parent" lane. */
  parent: string | null;
  /** The parent's title; `null` for "No parent" or a parent that isn't loaded. */
  title: string | null;
  type: Ticket["type"] | null;
  status: string | null;
  progress: Progress;
  /** Cards by column id, in dispatch order; every column has an entry. */
  cells: Record<string, Card[]>;
}

export interface Board {
  project: string;
  columns: Column[];
  lanes: Lane[];
}

export function board(store: Store, project: Project, now: Date): Board {
  const { workflow } = project;
  const tickets = store.tickets(project.slug);
  const byKey = new Map(tickets.map((t) => [t.key, t]));
  const categories = new Map(workflow.states.map((s) => [s.id, s.category]));
  const isDone = (t: Ticket) => categories.get(t.status) === "done";
  const runs = latestRunsInProgress(store.runs().filter((r) => r.project === project.slug));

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

  for (const column of columns) {
    const inColumn = leaves.filter((t) => t.status === column.id);
    for (const ticket of dispatchOrder(inColumn, tickets, isDone)) {
      const waiting = unfinishedDependencies(ticket, tickets, isDone);
      const run = runs.get(ticket.key);
      const state = cardState(column.category, waiting.length > 0, run, ticket, now);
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
        depends_on: ticket.depends_on ?? [],
        waiting_for: waiting,
        no_criteria: extractAcceptanceCriteria(ticket.body) === null,
        run: run?.id ?? null,
      });
    }
  }
  return { project: project.slug, columns, lanes: [...lanes.values()] };
}

function cardState(
  category: StateCategory,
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
  if (category === "review") return "review";
  return "ready";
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
