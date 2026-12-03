import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  checkDependsOn,
  compareForDispatch,
  dependenciesDone,
  dispatchOrder,
  findCycle,
  findCycleThrough,
  type OrderTicket,
  unblockCounts,
  unfinishedDependencies,
} from "./index.ts";

type T = OrderTicket & { done?: boolean };

const isDone = (t: T) => t.done === true;

function ticket(key: string, fields: Partial<T> = {}): T {
  return { key, created: "2026-11-01T00:00:00Z", ...fields };
}

const keys = (tickets: readonly { key: string }[]) => tickets.map((t) => t.key);

// --- Reference implementations, written differently from the code under test.

/** Transitive closure by Floyd–Warshall: reach[i][j] when i depends on j. */
function closure(tickets: readonly T[]): boolean[][] {
  const index = new Map(tickets.map((t, i) => [t.key, i]));
  const n = tickets.length;
  const reach = tickets.map(() => new Array<boolean>(n).fill(false));
  for (const [i, t] of tickets.entries()) {
    for (const dep of t.depends_on ?? []) {
      const j = index.get(dep);
      if (j !== undefined) (reach[i] as boolean[])[j] = true;
    }
  }
  for (let k = 0; k < n; k++)
    for (let i = 0; i < n; i++)
      for (let j = 0; j < n; j++)
        if (reach[i]?.[k] && reach[k]?.[j]) (reach[i] as boolean[])[j] = true;
  return reach;
}

const hasCycleRef = (tickets: readonly T[]) => closure(tickets).some((row, i) => row[i]);

// --- Generators.

const dateArb = fc
  .integer({ min: 0, max: 60 })
  .map((d) => new Date(Date.UTC(2026, 10, 1 + d)).toISOString().slice(0, 10));

const fieldsArb = fc.record({
  priority: fc.option(fc.constantFrom(1, 2, 3, 4), { nil: undefined }),
  due: fc.option(dateArb, { nil: null }),
  created: dateArb.map((d) => `${d}T00:00:00Z`),
  done: fc.boolean(),
});

/** Any graph, cycles allowed, with some dependencies on unknown keys. */
const graphArb = fc
  .integer({ min: 1, max: 9 })
  .chain((n) =>
    fc.array(
      fc.tuple(fieldsArb, fc.uniqueArray(fc.integer({ min: 1, max: n + 2 }), { maxLength: 4 })),
      { minLength: n, maxLength: n },
    ),
  )
  .map((rows) =>
    rows.map(([fields, deps], i) =>
      ticket(`T-${i + 1}`, {
        ...fields,
        depends_on: deps.filter((d) => d !== i + 1).map((d) => `T-${d}`),
      }),
    ),
  );

/** An acyclic graph: ticket i only depends on tickets placed before it in a shuffled order. */
const dagArb = fc.integer({ min: 1, max: 10 }).chain((n) =>
  fc
    .tuple(
      fc.shuffledSubarray(
        [...Array(n).keys()].map((i) => i + 1),
        { minLength: n, maxLength: n },
      ),
      fc.array(fc.tuple(fieldsArb, fc.array(fc.nat(), { maxLength: 4 })), {
        minLength: n,
        maxLength: n,
      }),
    )
    .map(([numbers, rows]) =>
      rows.map(([fields, picks], i) =>
        ticket(`T-${numbers[i]}`, {
          ...fields,
          depends_on: i === 0 ? [] : [...new Set(picks.map((p) => `T-${numbers[p % i]}`))],
        }),
      ),
    ),
);

// --- Cycles.

describe("findCycle", () => {
  test("finds no cycle in an acyclic graph", () => {
    expect(findCycle([ticket("A-1"), ticket("A-2", { depends_on: ["A-1"] })])).toBeNull();
  });

  test("returns the keys along a cycle", () => {
    const tickets = [
      ticket("A-1", { depends_on: ["A-2"] }),
      ticket("A-2", { depends_on: ["A-3"] }),
      ticket("A-3", { depends_on: ["A-1"] }),
    ];
    expect(findCycle(tickets)).toEqual(["A-1", "A-2", "A-3", "A-1"]);
  });

  test("ignores dependencies on unknown keys", () => {
    expect(findCycle([ticket("A-1", { depends_on: ["A-9"] })])).toBeNull();
  });

  test("property: finds a cycle exactly when there is one, and it is real", () => {
    fc.assert(
      fc.property(graphArb, (tickets) => {
        const cycle = findCycle(tickets);
        expect(cycle !== null).toBe(hasCycleRef(tickets));
        if (cycle) {
          expect(cycle[0]).toBe(cycle.at(-1) as string);
          const byKey = new Map(tickets.map((t) => [t.key, t]));
          for (let i = 0; i + 1 < cycle.length; i++) {
            expect(byKey.get(cycle[i] as string)?.depends_on).toContain(cycle[i + 1] as string);
          }
        }
      }),
    );
  });
});

describe("findCycleThrough", () => {
  const tickets = [
    ticket("A-1", { depends_on: ["A-2"] }),
    ticket("A-2", { depends_on: ["A-1"] }),
    ticket("A-3", { depends_on: ["A-4"] }),
    ticket("A-4", { depends_on: ["A-3"] }),
    ticket("A-5", { depends_on: ["A-1"] }),
  ];

  test("finds only a cycle through one of the keys, starting at it", () => {
    expect(findCycleThrough(tickets, ["A-4"])).toEqual(["A-4", "A-3", "A-4"]);
    expect(findCycleThrough(tickets, ["A-5"])).toBeNull();
    expect(findCycleThrough(tickets, [])).toBeNull();
  });

  test("property: through every key, it finds a cycle exactly when findCycle does, and it is real", () => {
    fc.assert(
      fc.property(graphArb, fc.array(fc.nat()), (tickets, picks) => {
        const all = tickets.map((t) => t.key);
        expect(findCycleThrough(tickets, all) !== null).toBe(findCycle(tickets) !== null);
        const keys = picks.map((p) => all[p % all.length] as string);
        const cycle = findCycleThrough(tickets, keys);
        if (cycle) {
          expect(keys).toContain(cycle[0] as string);
          expect(cycle[0]).toBe(cycle.at(-1) as string);
          const byKey = new Map(tickets.map((t) => [t.key, t]));
          for (let i = 0; i + 1 < cycle.length; i++) {
            expect(byKey.get(cycle[i] as string)?.depends_on).toContain(cycle[i + 1] as string);
          }
        }
      }),
    );
  });
});

describe("checkDependsOn", () => {
  const chain = [
    ticket("A-1"),
    ticket("A-2", { depends_on: ["A-1"] }),
    ticket("A-3", { depends_on: ["A-2"] }),
  ];

  test("accepts a change that keeps the graph acyclic", () => {
    expect(checkDependsOn(chain, "A-3", ["A-1", "A-2"])).toEqual({ ok: true });
    expect(checkDependsOn(chain, "A-4", ["A-3"])).toEqual({ ok: true });
  });

  test("rejects a change that closes a cycle, naming it", () => {
    const result = checkDependsOn(chain, "A-1", ["A-3"]);
    expect(result).toEqual({
      ok: false,
      cycle: ["A-1", "A-3", "A-2", "A-1"],
      reason: "depends_on would create a cycle: A-1 → A-3 → A-2 → A-1",
    });
  });

  test("rejects a ticket depending on itself", () => {
    expect(checkDependsOn(chain, "A-2", ["A-2"])).toMatchObject({
      ok: false,
      cycle: ["A-2", "A-2"],
    });
  });

  test("replaces the ticket's old dependencies rather than adding to them", () => {
    // A-2 no longer depends on A-1, so A-1 may now depend on A-2.
    const changed = chain.map((t) => (t.key === "A-2" ? ticket("A-2") : t));
    expect(checkDependsOn(changed, "A-1", ["A-2"])).toEqual({ ok: true });
  });

  test("property: closing any path in an acyclic graph is always rejected", () => {
    fc.assert(
      fc.property(dagArb, fc.nat(), fc.nat(), (tickets, i, j) => {
        const reach = closure(tickets);
        const from = i % tickets.length;
        const to = j % tickets.length;
        if (from !== to && !reach[from]?.[to]) return;
        // `from` reaches `to` (or is it); making `to` depend on `from` closes a cycle.
        const target = tickets[to] as T;
        const result = checkDependsOn(tickets, target.key, [
          ...(target.depends_on ?? []),
          (tickets[from] as T).key,
        ]);
        expect(result.ok).toBe(false);
      }),
    );
  });

  test("property: a change is rejected exactly when the result has a cycle", () => {
    fc.assert(
      fc.property(
        dagArb,
        fc.nat(),
        fc.uniqueArray(fc.nat(), { maxLength: 4 }),
        (tickets, i, picks) => {
          const target = tickets[i % tickets.length] as T;
          const dependsOn = [...new Set(picks.map((p) => (tickets[p % tickets.length] as T).key))];
          const after = tickets.map((t) => (t === target ? { ...t, depends_on: dependsOn } : t));
          const result = checkDependsOn(tickets, target.key, dependsOn);
          expect(result.ok).toBe(!hasCycleRef(after));
          if (!result.ok) {
            expect(result.cycle[0]).toBe(target.key);
            expect(result.cycle.at(-1)).toBe(target.key);
          }
        },
      ),
    );
  });

  test("property: applying only accepted changes never leaves a cycle", () => {
    fc.assert(
      fc.property(
        fc
          .integer({ min: 1, max: 8 })
          .chain((n) =>
            fc.tuple(
              fc.constant(n),
              fc.array(
                fc.tuple(
                  fc.integer({ min: 1, max: n }),
                  fc.uniqueArray(fc.integer({ min: 1, max: n }), { maxLength: 3 }),
                ),
                { maxLength: 30 },
              ),
            ),
          ),
        ([n, changes]) => {
          let tickets = [...Array(n).keys()].map((i) => ticket(`T-${i + 1}`));
          for (const [k, deps] of changes) {
            const key = `T-${k}`;
            const dependsOn = deps.map((d) => `T-${d}`);
            if (checkDependsOn(tickets, key, dependsOn).ok) {
              tickets = tickets.map((t) => (t.key === key ? { ...t, depends_on: dependsOn } : t));
            }
            expect(hasCycleRef(tickets)).toBe(false);
          }
        },
      ),
    );
  });
});

// --- Dependencies done.

describe("unfinishedDependencies and dependenciesDone", () => {
  const tickets = [ticket("A-1", { done: true }), ticket("A-2"), ticket("A-3", { done: true })];

  test("a ticket with no dependencies, or only done ones, is not blocked", () => {
    expect(dependenciesDone(ticket("A-9"), tickets, isDone)).toBe(true);
    const t = ticket("A-9", { depends_on: ["A-1", "A-3"] });
    expect(unfinishedDependencies(t, tickets, isDone)).toEqual([]);
    expect(dependenciesDone(t, tickets, isDone)).toBe(true);
  });

  test("a dependency that isn't done blocks", () => {
    const t = ticket("A-9", { depends_on: ["A-1", "A-2"] });
    expect(unfinishedDependencies(t, tickets, isDone)).toEqual(["A-2"]);
    expect(dependenciesDone(t, tickets, isDone)).toBe(false);
  });

  test("a key that names no ticket counts as not done, so it blocks", () => {
    const t = ticket("A-9", { depends_on: ["A-1", "B-7"] });
    expect(unfinishedDependencies(t, tickets, isDone)).toEqual(["B-7"]);
    expect(dependenciesDone(t, tickets, isDone)).toBe(false);
  });

  test("property: done exactly when every key names a done ticket", () => {
    fc.assert(
      fc.property(graphArb, (tickets) => {
        const byKey = new Map(tickets.map((t) => [t.key, t]));
        for (const t of tickets) {
          const expected = (t.depends_on ?? []).every((k) => byKey.get(k)?.done === true);
          expect(dependenciesDone(t, tickets, isDone)).toBe(expected);
        }
      }),
    );
  });
});

// --- Unblock counts.

describe("unblockCounts", () => {
  test("counts direct and transitive dependents that aren't done", () => {
    const tickets = [
      ticket("A-1"),
      ticket("A-2", { depends_on: ["A-1"] }),
      ticket("A-3", { depends_on: ["A-2"], done: true }),
      ticket("A-4", { depends_on: ["A-3"] }),
      ticket("A-5", { depends_on: ["A-1", "A-2"] }),
    ];
    const counts = unblockCounts(tickets, isDone);
    // A-1 ← A-2, A-5, A-3 (done, not counted), A-4 (through A-3).
    expect(Object.fromEntries(counts)).toEqual({
      "A-1": 3,
      "A-2": 2,
      "A-3": 1,
      "A-4": 0,
      "A-5": 0,
    });
  });

  test("property: matches the transitive closure", () => {
    fc.assert(
      fc.property(graphArb, (tickets) => {
        const reach = closure(tickets);
        const counts = unblockCounts(tickets, isDone);
        for (const [j, t] of tickets.entries()) {
          const expected = tickets.filter((u, i) => i !== j && reach[i]?.[j] && !u.done).length;
          expect(counts.get(t.key)).toBe(expected);
        }
      }),
    );
  });
});

// --- Order.

describe("compareForDispatch", () => {
  const sorted = (tickets: T[], counts = new Map<string, number>()) =>
    keys([...tickets].sort((a, b) => compareForDispatch(a, b, counts)));

  test("priority first, 1 before 4, default 3", () => {
    expect(
      sorted([ticket("A-1", { priority: 4 }), ticket("A-2"), ticket("A-3", { priority: 1 })]),
    ).toEqual(["A-3", "A-2", "A-1"]);
  });

  test("then the highest unblock count", () => {
    const counts = new Map([
      ["A-1", 1],
      ["A-2", 5],
    ]);
    expect(sorted([ticket("A-1"), ticket("A-2"), ticket("A-3")], counts)).toEqual([
      "A-2",
      "A-1",
      "A-3",
    ]);
  });

  test("then the earliest due, empty last; a date is the start of its day", () => {
    expect(
      sorted([
        ticket("A-1"),
        ticket("A-2", { due: "2026-12-20" }),
        ticket("A-3", { due: "2026-12-05T12:00:00Z" }),
        ticket("A-4", { due: "2026-12-05" }),
      ]),
    ).toEqual(["A-4", "A-3", "A-2", "A-1"]);
  });

  test("then the oldest created, then the key by number", () => {
    expect(
      sorted([
        ticket("A-10"),
        ticket("A-9"),
        ticket("A-3", { created: "2026-11-30T00:00:00Z" }),
        ticket("A-2", { created: "2026-10-01T00:00:00Z" }),
      ]),
    ).toEqual(["A-2", "A-9", "A-10", "A-3"]);
  });
});

describe("dispatchOrder", () => {
  test("follows §7.2 among independent tickets", () => {
    const tickets = [
      ticket("A-1", { priority: 2 }),
      ticket("A-2", { priority: 1 }),
      ticket("A-3"),
      ticket("A-4", { depends_on: ["A-3"] }),
      ticket("A-5", { due: "2026-12-01" }),
    ];
    const ready = tickets.filter((t) => t.key !== "A-4");
    expect(keys(dispatchOrder(ready, tickets, isDone))).toEqual(["A-2", "A-1", "A-3", "A-5"]);
  });

  test("never puts a ticket before one it depends on, even with a better priority", () => {
    const tickets = [
      ticket("A-1", { priority: 4 }),
      ticket("A-2", { depends_on: ["A-1"], done: true }),
      ticket("A-3", { priority: 1, depends_on: ["A-2"] }),
      ticket("A-4", { priority: 2 }),
    ];
    const ready = [tickets[2] as T, tickets[0] as T, tickets[3] as T];
    expect(keys(dispatchOrder(ready, tickets, isDone))).toEqual(["A-4", "A-1", "A-3"]);
  });

  test("still orders every ticket when depends_on holds a cycle", () => {
    const tickets = [
      ticket("A-1", { depends_on: ["A-2"] }),
      ticket("A-2", { depends_on: ["A-1"], priority: 1 }),
    ];
    expect(keys(dispatchOrder(tickets, tickets, isDone))).toEqual(["A-2", "A-1"]);
  });

  test("with a cycle, a ticket off the cycle still waits for it", () => {
    const tickets = [
      ticket("A-1", { depends_on: ["A-2"] }),
      ticket("A-2", { depends_on: ["A-1"] }),
      ticket("A-3", { depends_on: ["A-1"], priority: 1 }),
    ];
    expect(keys(dispatchOrder(tickets, tickets, isDone))).toEqual(["A-1", "A-2", "A-3"]);
  });

  test("property: with cycles, a ticket comes after every dependency not on its cycle", () => {
    fc.assert(
      fc.property(
        graphArb,
        fc.array(fc.boolean(), { minLength: 9, maxLength: 9 }),
        (tickets, pick) => {
          const ready = tickets.filter((_, i) => pick[i]);
          const order = dispatchOrder(ready, tickets, isDone);
          expect(keys(order).toSorted()).toEqual(keys(ready).toSorted());

          const reach = closure(tickets);
          const index = new Map(tickets.map((t, i) => [t.key, i]));
          const position = new Map(order.map((t, p) => [t.key, p]));
          for (const a of ready) {
            for (const b of ready) {
              const [i, j] = [index.get(a.key) as number, index.get(b.key) as number];
              if (reach[i]?.[j] && !reach[j]?.[i]) {
                expect(position.get(b.key) as number).toBeLessThan(position.get(a.key) as number);
              }
            }
          }
        },
      ),
    );
  });

  test("property: the order is a topological order of the ready tickets", () => {
    fc.assert(
      fc.property(
        dagArb,
        fc.array(fc.boolean(), { minLength: 10, maxLength: 10 }),
        (tickets, pick) => {
          const ready = tickets.filter((_, i) => pick[i]);
          const order = dispatchOrder(ready, tickets, isDone);
          expect(keys(order).toSorted()).toEqual(keys(ready).toSorted());

          const reach = closure(tickets);
          const index = new Map(tickets.map((t, i) => [t.key, i]));
          const position = new Map(order.map((t, p) => [t.key, p]));
          for (const a of ready) {
            for (const b of ready) {
              if (reach[index.get(a.key) as number]?.[index.get(b.key) as number]) {
                // a depends on b: b comes first.
                expect(position.get(b.key) as number).toBeLessThan(position.get(a.key) as number);
              }
            }
          }
        },
      ),
    );
  });

  test("property: without dependencies between them, ready tickets follow §7.2 exactly", () => {
    fc.assert(
      fc.property(dagArb, (tickets) => {
        // Tickets with no dependencies are never ordered against each other by the graph.
        const ready = tickets.filter((t) => (t.depends_on ?? []).length === 0);
        const reach = closure(tickets);
        const index = new Map(tickets.map((t, i) => [t.key, i]));
        const independent = ready.every((a) =>
          ready.every((b) => !reach[index.get(a.key) as number]?.[index.get(b.key) as number]),
        );
        if (!independent) return;
        const counts = unblockCounts(tickets, isDone);
        const expected = [...ready].sort((a, b) => compareForDispatch(a, b, counts));
        expect(keys(dispatchOrder(ready, tickets, isDone))).toEqual(keys(expected));
      }),
    );
  });

  test("property: a dependency of an unfinished ticket outranks it on unblock count", () => {
    fc.assert(
      fc.property(dagArb, (tickets) => {
        const counts = unblockCounts(tickets, isDone);
        const reach = closure(tickets);
        for (const [i, a] of tickets.entries()) {
          for (const [j, b] of tickets.entries()) {
            if (reach[i]?.[j] && !a.done) {
              expect(counts.get(b.key) as number).toBeGreaterThan(counts.get(a.key) as number);
            }
          }
        }
      }),
    );
  });
});

describe("performance", () => {
  const SIZE = 5000;
  const LIMIT_MS = 50;

  function timed(tickets: T[]): number {
    const start = performance.now();
    const order = dispatchOrder(tickets, tickets, isDone);
    const elapsed = performance.now() - start;
    expect(order).toHaveLength(tickets.length);
    return elapsed;
  }

  test(`orders a ${SIZE}-ticket chain in under ${LIMIT_MS} ms`, () => {
    const tickets = Array.from({ length: SIZE }, (_, i) =>
      ticket(`T-${i + 1}`, { depends_on: i === 0 ? [] : [`T-${i}`] }),
    );
    expect(timed(tickets)).toBeLessThan(LIMIT_MS);
  });

  test(`orders a ${SIZE}-ticket random DAG in under ${LIMIT_MS} ms`, () => {
    // A fixed seed (LCG) so the graph is the same on every run.
    let seed = 42;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const tickets = Array.from({ length: SIZE }, (_, i) =>
      ticket(`T-${i + 1}`, {
        priority: (1 + Math.floor(random() * 4)) as 1 | 2 | 3 | 4,
        done: random() < 0.2,
        depends_on:
          i === 0
            ? []
            : [...new Set(Array.from({ length: 3 }, () => `T-${1 + Math.floor(random() * i)}`))],
      }),
    );
    expect(timed(tickets)).toBeLessThan(LIMIT_MS);
  });
});
