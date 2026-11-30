/**
 * The dependency graph of a project's tickets (§5.2, §7.2): cycle detection,
 * unblock counts and dispatch order. Pure functions over ticket front matter.
 *
 * An edge goes from a ticket to each key in its `depends_on`. Keys that name
 * no known ticket are ignored: they don't block, and they can't close a cycle.
 */
import { DEFAULT_PRIORITY, type Priority, TICKET_KEY_PATTERN } from "../model/common.ts";

/** The fields the graph needs; a full `Ticket` fits. */
export interface GraphTicket {
  key: string;
  depends_on?: readonly string[] | undefined;
}

/** The fields the dispatch order needs (§7.2); a full `Ticket` fits. */
export interface OrderTicket extends GraphTicket {
  priority?: Priority | undefined;
  due?: string | null | undefined;
  created: string;
}

/** Tells whether a ticket is in a `done` state of its project's workflow. */
export type IsDone<T> = (ticket: T) => boolean;

/** Adjacency: key → the keys it depends on that are known tickets. */
function dependencies(tickets: Iterable<GraphTicket>): Map<string, string[]> {
  const list = [...tickets];
  const known = new Set(list.map((t) => t.key));
  const graph = new Map<string, string[]>();
  for (const t of list) {
    graph.set(
      t.key,
      [...new Set(t.depends_on ?? [])].filter((dep) => known.has(dep)),
    );
  }
  return graph;
}

/** Adjacency reversed: key → the keys that depend on it directly. */
function dependents(graph: Map<string, string[]>): Map<string, string[]> {
  const reversed = new Map<string, string[]>();
  for (const key of graph.keys()) reversed.set(key, []);
  for (const [key, deps] of graph) {
    for (const dep of deps) reversed.get(dep)?.push(key);
  }
  return reversed;
}

/** Every key reachable from `start` (not including `start` unless on a cycle). */
function reachable(graph: Map<string, string[]>, start: string): Set<string> {
  const seen = new Set<string>();
  const stack = [...(graph.get(start) ?? [])];
  while (stack.length > 0) {
    const key = stack.pop() as string;
    if (seen.has(key)) continue;
    seen.add(key);
    stack.push(...(graph.get(key) ?? []));
  }
  return seen;
}

/** A path of dependencies from `from` to `to`, both included, or `null`. */
function path(graph: Map<string, string[]>, from: string, to: string): string[] | null {
  const previous = new Map<string, string | null>([[from, null]]);
  const queue = [from];
  while (queue.length > 0) {
    const key = queue.shift() as string;
    if (key === to) {
      const result = [key];
      for (let k = previous.get(key); k != null; k = previous.get(k)) result.unshift(k);
      return result;
    }
    for (const dep of graph.get(key) ?? []) {
      if (!previous.has(dep)) {
        previous.set(dep, key);
        queue.push(dep);
      }
    }
  }
  return null;
}

/**
 * Finds a cycle in `depends_on`, as the keys along it with the first key
 * repeated at the end (`["A-1", "A-2", "A-1"]`), or returns `null`.
 */
export function findCycle(tickets: Iterable<GraphTicket>): string[] | null {
  const graph = dependencies(tickets);
  const state = new Map<string, "open" | "closed">();
  const stack: string[] = [];

  const visit = (key: string): string[] | null => {
    state.set(key, "open");
    stack.push(key);
    for (const dep of graph.get(key) ?? []) {
      const s = state.get(dep);
      if (s === "open") return [...stack.slice(stack.indexOf(dep)), dep];
      if (s === undefined) {
        const cycle = visit(dep);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    state.set(key, "closed");
    return null;
  };

  for (const key of graph.keys()) {
    if (state.has(key)) continue;
    const cycle = visit(key);
    if (cycle) return cycle;
  }
  return null;
}

export type DependsOnCheck = { ok: true } | { ok: false; cycle: string[]; reason: string };

/**
 * Checks a change to one ticket's `depends_on` (§5.2: the engine rejects a
 * change that would create a cycle). `tickets` are the project's tickets as
 * they are now; `key` may be a new ticket. On rejection, `cycle` is the
 * cycle the change would create, starting and ending at `key`.
 */
export function checkDependsOn(
  tickets: Iterable<GraphTicket>,
  key: string,
  dependsOn: readonly string[],
): DependsOnCheck {
  const changed = [...tickets].filter((t) => t.key !== key);
  changed.push({ key, depends_on: dependsOn });
  const graph = dependencies(changed);
  for (const dep of graph.get(key) ?? []) {
    const back = path(graph, dep, key);
    if (back) {
      const cycle = [key, ...back];
      return { ok: false, cycle, reason: `depends_on would create a cycle: ${cycle.join(" → ")}` };
    }
  }
  return { ok: true };
}

/**
 * The unblock count of every ticket (§7.2): the number of tickets that,
 * directly or through other tickets, depend on it and aren't done.
 */
export function unblockCounts<T extends GraphTicket>(
  tickets: Iterable<T>,
  isDone: IsDone<T>,
): Map<string, number> {
  const list = [...tickets];
  const done = new Set(list.filter(isDone).map((t) => t.key));
  const reversed = dependents(dependencies(list));
  const counts = new Map<string, number>();
  for (const key of reversed.keys()) {
    let count = 0;
    for (const k of reachable(reversed, key)) if (k !== key && !done.has(k)) count++;
    counts.set(key, count);
  }
  return counts;
}

/** A date or date-time as milliseconds; a date alone is the start of that day, UTC. */
function time(value: string): number {
  return Date.parse(value);
}

function compareKeys(a: string, b: string): number {
  if (TICKET_KEY_PATTERN.test(a) && TICKET_KEY_PATTERN.test(b)) {
    const [pa, na] = [a.slice(0, a.lastIndexOf("-")), Number(a.slice(a.lastIndexOf("-") + 1))];
    const [pb, nb] = [b.slice(0, b.lastIndexOf("-")), Number(b.slice(b.lastIndexOf("-") + 1))];
    if (pa !== pb) return pa < pb ? -1 : 1;
    return na - nb;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Compares two tickets by the §7.2 rules: priority (1 first), unblock count
 * (highest first), `due` (earliest first, empty last), `created` (oldest
 * first), and finally the key, so the order is total.
 */
export function compareForDispatch(
  a: OrderTicket,
  b: OrderTicket,
  counts: ReadonlyMap<string, number>,
): number {
  const priority = (a.priority ?? DEFAULT_PRIORITY) - (b.priority ?? DEFAULT_PRIORITY);
  if (priority !== 0) return priority;
  const unblock = (counts.get(b.key) ?? 0) - (counts.get(a.key) ?? 0);
  if (unblock !== 0) return unblock;
  if (a.due != null || b.due != null) {
    if (a.due == null) return 1;
    if (b.due == null) return -1;
    const due = time(a.due) - time(b.due);
    if (due !== 0) return due;
  }
  const created = time(a.created) - time(b.created);
  if (created !== 0) return created;
  return compareKeys(a.key, b.key);
}

/**
 * Orders `selected` tickets for dispatch (§7.2); the board uses the same
 * order inside a cell. `tickets` are all of the project's tickets, used for
 * unblock counts and dependencies.
 *
 * The §7.2 rules decide, except that a ticket never comes before one it
 * depends on, directly or through other tickets: the result is a
 * topological order of `selected` (D37). If `depends_on` holds a cycle
 * anyway (a file edited by hand), the tickets on it fall back to the rules.
 */
export function dispatchOrder<T extends OrderTicket>(
  selected: Iterable<T>,
  tickets: Iterable<T>,
  isDone: IsDone<T>,
): T[] {
  const all = [...tickets];
  const chosen = [...new Map([...selected].map((t) => [t.key, t])).values()];
  const counts = unblockCounts(all, isDone);
  const graph = dependencies([...all, ...chosen.filter((t) => !all.some((a) => a.key === t.key))]);
  const keys = new Set(chosen.map((t) => t.key));

  // For each chosen ticket, the chosen tickets it waits for.
  const waitsFor = new Map<string, Set<string>>();
  for (const t of chosen) {
    const deps = reachable(graph, t.key);
    waitsFor.set(t.key, new Set([...deps].filter((k) => keys.has(k) && k !== t.key)));
  }

  const compare = (a: T, b: T) => compareForDispatch(a, b, counts);
  const best = (pool: T[]) => pool.reduce((b, t) => (compare(t, b) < 0 ? t : b));
  const remaining = new Map(chosen.map((t) => [t.key, t]));
  const order: T[] = [];
  while (remaining.size > 0) {
    const pool = [...remaining.values()];
    const free = pool.filter((t) =>
      [...(waitsFor.get(t.key) ?? [])].every((k) => !remaining.has(k)),
    );
    const next = best(free.length > 0 ? free : pool);
    order.push(next);
    remaining.delete(next.key);
  }
  return order;
}
