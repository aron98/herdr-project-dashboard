/**
 * The dependency graph of a project's tickets (§5.2, §7.2): cycle detection,
 * unblock counts and dispatch order. Pure functions over ticket front matter.
 *
 * An edge goes from a ticket to each key in its `depends_on`. A key that
 * names no known ticket counts as not done, so it blocks (D37); it has no
 * edges of its own, so it can't close a cycle or change the order.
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

/**
 * The keys in `ticket.depends_on` that aren't done, in their order: tickets
 * not in a `done` state, and keys that name no ticket in `tickets` (D37).
 */
export function unfinishedDependencies<T extends GraphTicket>(
  ticket: GraphTicket,
  tickets: Iterable<T>,
  isDone: IsDone<T>,
): string[] {
  const byKey = new Map<string, T>();
  for (const t of tickets) byKey.set(t.key, t);
  return [...new Set(ticket.depends_on ?? [])].filter((key) => {
    const dep = byKey.get(key);
    return dep === undefined || !isDone(dep);
  });
}

/** The `deps_done` rule (§6.3): every key in `depends_on` names a done ticket. */
export function dependenciesDone<T extends GraphTicket>(
  ticket: GraphTicket,
  tickets: Iterable<T>,
  isDone: IsDone<T>,
): boolean {
  return unfinishedDependencies(ticket, tickets, isDone).length === 0;
}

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

/**
 * Finds a cycle in `depends_on` that goes through one of `keys`, as
 * {@link findCycle} does, starting at that key; cycles elsewhere are left
 * alone. Returns `null` when there is none.
 */
export function findCycleThrough(
  tickets: Iterable<GraphTicket>,
  keys: Iterable<string>,
): string[] | null {
  const graph = dependencies(tickets);
  for (const key of keys) {
    for (const dep of graph.get(key) ?? []) {
      const back = path(graph, dep, key);
      if (back) return [key, ...back];
    }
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

/** The graph with tickets numbered 0…n-1, for the linear-time algorithms below. */
interface Indexed {
  keys: string[];
  /** deps[i]: the tickets ticket i depends on (known tickets, no repeats). */
  deps: number[][];
  /** users[i]: the tickets that depend on ticket i directly. */
  users: number[][];
}

function indexed(tickets: readonly GraphTicket[]): Indexed {
  // A repeated key: the last ticket wins, as in `dependencies`.
  const index = new Map<string, number>();
  const source = new Map<string, GraphTicket>();
  for (const t of tickets) {
    if (!index.has(t.key)) index.set(t.key, index.size);
    source.set(t.key, t);
  }
  const keys = [...index.keys()];
  const deps: number[][] = [];
  const users: number[][] = keys.map(() => []);
  for (const [i, key] of keys.entries()) {
    const row: number[] = [];
    for (const dep of source.get(key)?.depends_on ?? []) {
      const d = index.get(dep);
      if (d !== undefined && !row.includes(d)) row.push(d);
    }
    deps.push(row);
    for (const d of row) users[d]?.push(i);
  }
  return { keys, deps, users };
}

/**
 * Strongly connected components (Tarjan, iterative). Components come out
 * dependencies first: a component is listed after every component it depends on.
 * `cyclic[c]` tells whether component c holds a cycle.
 */
interface Components {
  /** comp[i]: the component of ticket i. */
  comp: Int32Array;
  members: number[][];
  cyclic: boolean[];
}

function components({ deps }: Indexed): Components {
  const n = deps.length;
  const comp = new Int32Array(n).fill(-1);
  const low = new Int32Array(n);
  const order = new Int32Array(n).fill(-1);
  const onStack = new Uint8Array(n);
  const stack: number[] = [];
  const members: number[][] = [];
  const cyclic: boolean[] = [];
  let counter = 0;
  for (let root = 0; root < n; root++) {
    if (order[root] !== -1) continue;
    const work: [number, number][] = [[root, 0]];
    while (work.length > 0) {
      const frame = work[work.length - 1] as [number, number];
      const [v, i] = frame;
      if (i === 0) {
        order[v] = low[v] = counter++;
        stack.push(v);
        onStack[v] = 1;
      }
      const vDeps = deps[v] as number[];
      if (i < vDeps.length) {
        frame[1] = i + 1;
        const w = vDeps[i] as number;
        if (order[w] === -1) work.push([w, 0]);
        else if (onStack[w]) low[v] = Math.min(low[v] as number, order[w] as number);
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low[parent[0]] = Math.min(low[parent[0]] as number, low[v] as number);
      if (low[v] === order[v]) {
        const c = members.length;
        const group: number[] = [];
        let w: number;
        do {
          w = stack.pop() as number;
          onStack[w] = 0;
          comp[w] = c;
          group.push(w);
        } while (w !== v);
        members.push(group);
        cyclic.push(group.length > 1 || vDeps.includes(v));
      }
    }
  }
  return { comp, members, cyclic };
}

function setBit(bits: Int32Array, row: number, bit: number): void {
  const w = row + (bit >>> 5);
  bits[w] = (bits[w] as number) | (1 << (bit & 31));
}

function popcount(x: number): number {
  let v = x - ((x >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/**
 * The unblock count of every ticket (§7.2): the number of tickets that,
 * directly or through other tickets, depend on it and aren't done.
 *
 * Works on the components of the graph with one bitset per component, so
 * it takes O((n + e) · n / 32) time and n² / 8 bytes. Tickets are numbered
 * in component order, so a component's bitset only has bits from its own
 * position on, and the loops skip the words before it.
 */
export function unblockCounts<T extends GraphTicket>(
  tickets: Iterable<T>,
  isDone: IsDone<T>,
): Map<string, number> {
  const list = [...tickets];
  const graph = indexed(list);
  const totals = countAbove(graph, components(graph), undone(graph, list, isDone));
  return new Map(graph.keys.map((key, i) => [key, totals[i] as number]));
}

/** undone[i] is 1 when ticket i isn't done. */
function undone<T extends GraphTicket>(
  graph: Indexed,
  tickets: readonly T[],
  isDone: IsDone<T>,
): Uint8Array {
  const done = new Set(tickets.filter(isDone).map((t) => t.key));
  const result = new Uint8Array(graph.keys.length);
  for (const [i, key] of graph.keys.entries()) if (!done.has(key)) result[i] = 1;
  return result;
}

/** The unblock count of each ticket of `graph`, by index. */
function countAbove(
  graph: Indexed,
  { comp, members, cyclic }: Components,
  counted: Uint8Array,
): Int32Array {
  const n = graph.keys.length;
  const words = (n + 31) >>> 5;

  // pos[i]: ticket i's bit; first[c]: the first word component c can use.
  const pos = new Int32Array(n);
  const first = new Int32Array(members.length);
  let next = 0;
  for (let c = 0; c < members.length; c++) {
    first[c] = next >>> 5;
    for (const m of members[c] as number[]) pos[m] = next++;
  }

  // Row c of `above`: every unfinished ticket that depends on component c,
  // directly or not. Dependents come later in `members`, so walk it backwards.
  // Int32Array, not Uint32Array: values stay small integers for the JIT.
  const above = new Int32Array(members.length * words);
  const total = new Int32Array(members.length);
  for (let c = members.length - 1; c >= 0; c--) {
    const row = c * words;
    for (const m of members[c] as number[]) {
      if (cyclic[c] && counted[m]) setBit(above, row, pos[m] as number);
      for (const u of graph.users[m] as number[]) {
        const cu = comp[u] as number;
        if (cu === c) continue;
        if (counted[u]) setBit(above, row, pos[u] as number);
        const other = cu * words;
        for (let w = first[cu] as number; w < words; w++)
          above[row + w] = (above[row + w] as number) | (above[other + w] as number);
      }
    }
    let count = 0;
    for (let w = first[c] as number; w < words; w++) count += popcount(above[row + w] as number);
    total[c] = count;
  }

  const result = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const c = comp[i] as number;
    // A ticket on a cycle depends on itself; it doesn't count.
    result[i] = (total[c] as number) - (cyclic[c] && counted[i] ? 1 : 0);
  }
  return result;
}

/** A date or date-time as milliseconds; a date alone is the start of that day, UTC. */
function time(value: string | null | undefined): number | null {
  if (value == null) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** The §7.2 sort keys of a ticket, parsed once. */
interface SortKey {
  priority: number;
  unblock: number;
  /** `null` when empty or unparsable: last. */
  due: number | null;
  /** `null` when unparsable: last. */
  created: number | null;
  key: string;
  /** For a `<PREFIX>-<n>` key, the prefix and n, so `A-9` sorts before `A-10`. */
  prefix: string | null;
  number: number;
}

function sortKey(t: OrderTicket, unblock: number): SortKey {
  const valid = TICKET_KEY_PATTERN.test(t.key);
  const dash = t.key.lastIndexOf("-");
  return {
    priority: t.priority ?? DEFAULT_PRIORITY,
    unblock,
    due: time(t.due),
    created: time(t.created),
    key: t.key,
    prefix: valid ? t.key.slice(0, dash) : null,
    number: valid ? Number(t.key.slice(dash + 1)) : 0,
  };
}

/** Earliest first, `null` last. */
function compareTimes(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

function compareKeys(a: SortKey, b: SortKey): number {
  if (a.prefix !== null && b.prefix !== null) {
    if (a.prefix !== b.prefix) return a.prefix < b.prefix ? -1 : 1;
    return a.number - b.number;
  }
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function compareSortKeys(a: SortKey, b: SortKey): number {
  return (
    a.priority - b.priority ||
    b.unblock - a.unblock ||
    compareTimes(a.due, b.due) ||
    compareTimes(a.created, b.created) ||
    compareKeys(a, b)
  );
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
  return compareSortKeys(sortKey(a, counts.get(a.key) ?? 0), sortKey(b, counts.get(b.key) ?? 0));
}

/** A binary min-heap. */
class Heap<V> {
  private items: V[] = [];
  constructor(private readonly less: (a: V, b: V) => boolean) {}
  get size(): number {
    return this.items.length;
  }
  push(item: V): void {
    const items = this.items;
    items.push(item);
    let i = items.length - 1;
    while (i > 0) {
      const p = (i - 1) >>> 1;
      if (!this.less(items[i] as V, items[p] as V)) break;
      [items[i], items[p]] = [items[p] as V, items[i] as V];
      i = p;
    }
  }
  pop(): V {
    const items = this.items;
    const top = items[0] as V;
    const last = items.pop() as V;
    if (items.length > 0) {
      items[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < items.length && this.less(items[l] as V, items[m] as V)) m = l;
        if (r < items.length && this.less(items[r] as V, items[m] as V)) m = r;
        if (m === i) break;
        [items[i], items[m]] = [items[m] as V, items[i] as V];
        i = m;
      }
    }
    return top;
  }
}

/**
 * Orders `selected` tickets for dispatch (§7.2); the board uses the same
 * order inside a cell. `tickets` are all of the project's tickets, used for
 * unblock counts and dependencies.
 *
 * The §7.2 rules decide, except that a ticket never comes before one it
 * depends on, directly or through other tickets: the result is a
 * topological order of `selected` (D37). If `depends_on` holds a cycle
 * anyway (a file edited by hand), the tickets on the cycle are ordered
 * among themselves by the rules, and still come after the tickets the cycle
 * depends on and before the tickets that depend on it.
 *
 * Kahn's algorithm over the graph's components with a heap on the §7.2
 * keys: O((n + e) log n) after the unblock counts.
 */
export function dispatchOrder<T extends OrderTicket>(
  selected: Iterable<T>,
  tickets: Iterable<T>,
  isDone: IsDone<T>,
): T[] {
  const all = [...tickets];
  const chosen = new Map([...selected].map((t) => [t.key, t]));
  // Selected tickets missing from `tickets` join the graph for ordering, but
  // neither have nor add to unblock counts.
  const known = new Set(all.map((t) => t.key));
  const extra = [...chosen.values()].filter((t) => !known.has(t.key));
  const graph = indexed([...all, ...extra]);
  const comps = components(graph);
  const { comp, members } = comps;
  const counted = undone(graph, all, isDone);
  for (let i = known.size; i < graph.keys.length; i++) counted[i] = 0;
  const counts = countAbove(graph, comps, counted);
  for (let i = known.size; i < graph.keys.length; i++) counts[i] = 0;

  // Per component: the components it waits for, the ones waiting for it,
  // and how many of its tickets are still to be placed.
  const waiting = new Int32Array(members.length);
  const next: number[][] = members.map(() => []);
  const left = new Int32Array(members.length);
  const seen = new Int32Array(members.length).fill(-1);
  for (const [c, group] of members.entries()) {
    for (const m of group) {
      if (chosen.has(graph.keys[m] as string)) left[c] = (left[c] as number) + 1;
      for (const d of graph.deps[m] as number[]) {
        const cd = comp[d] as number;
        if (cd === c || seen[cd] === c) continue;
        seen[cd] = c;
        waiting[c] = (waiting[c] as number) + 1;
        next[cd]?.push(c);
      }
    }
  }

  type Entry = { ticket: T; sort: SortKey; comp: number };
  const heap = new Heap<Entry>((a, b) => compareSortKeys(a.sort, b.sort) < 0);
  const order: T[] = [];

  // Components with nothing to place pass straight through.
  const free: number[] = [];
  const release = (c: number) => {
    if (left[c] === 0) {
      free.push(c);
      return;
    }
    for (const m of members[c] as number[]) {
      const ticket = chosen.get(graph.keys[m] as string);
      if (ticket) heap.push({ ticket, sort: sortKey(ticket, counts[m] as number), comp: c });
    }
  };
  const drain = () => {
    while (free.length > 0) {
      const c = free.pop() as number;
      for (const u of next[c] as number[]) {
        waiting[u] = (waiting[u] as number) - 1;
        if (waiting[u] === 0) release(u);
      }
    }
  };

  for (let c = 0; c < members.length; c++) if (waiting[c] === 0) release(c);
  drain();
  while (heap.size > 0) {
    const { ticket, comp: c } = heap.pop();
    order.push(ticket);
    left[c] = (left[c] as number) - 1;
    if (left[c] === 0) {
      free.push(c);
      drain();
    }
  }
  return order;
}
