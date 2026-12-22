import { describe, expect, test } from "bun:test";
import type { RunState } from "../model/run.ts";
import { DEFAULT_WORKFLOW } from "../workflow/default.ts";
import {
  blockedTickets,
  inboxCount,
  leafTickets,
  type MetricsRun,
  type MetricsSchedule,
  type MetricsTicket,
  nextScheduledRun,
  PULSE_STATE_COLOURS,
  progress,
  pulseRow,
  pulseState,
  runningCount,
} from "./index.ts";

const workflow = DEFAULT_WORKFLOW;

function ticket(key: string, status: string, fields: Partial<MetricsTicket> = {}): MetricsTicket {
  return { key, status, ...fields };
}

function run(ticket: string | null, state: RunState, project = "dash"): MetricsRun {
  return { project, ticket, state };
}

const keys = (tickets: readonly { key: string }[]) => tickets.map((t) => t.key).sort();

describe("leafTickets", () => {
  test("a ticket with children isn't a leaf, whatever its type", () => {
    const tickets = [
      ticket("D-1", "todo"), // epic with a story
      ticket("D-2", "todo", { parent: "D-1" }), // story with a task
      ticket("D-3", "todo", { parent: "D-2" }),
      ticket("D-4", "todo", { parent: "D-1" }),
    ];
    expect(keys(leafTickets(tickets))).toEqual(["D-3", "D-4"]);
  });

  test("an epic without children is a leaf", () => {
    expect(keys(leafTickets([ticket("D-1", "todo")]))).toEqual(["D-1"]);
  });

  test("a cancelled child still makes its parent not a leaf", () => {
    const tickets = [ticket("D-1", "done"), ticket("D-2", "cancelled", { parent: "D-1" })];
    expect(keys(leafTickets(tickets))).toEqual(["D-2"]);
  });

  test("a parent that isn't among the tickets doesn't matter", () => {
    expect(keys(leafTickets([ticket("D-2", "todo", { parent: "D-9" })]))).toEqual(["D-2"]);
  });
});

describe("progress", () => {
  test("done leaf tickets ÷ (all leaf tickets − cancelled)", () => {
    const tickets = [
      ticket("D-1", "done"),
      ticket("D-2", "done"),
      ticket("D-3", "in_progress"),
      ticket("D-4", "human_review"),
      ticket("D-5", "triage"),
      ticket("D-6", "cancelled"),
      ticket("D-7", "cancelled"),
    ];
    expect(progress(tickets, workflow)).toEqual({ done: 2, total: 5, percent: 40 });
  });

  test("cancelled tickets are left out, not counted as done or open", () => {
    const tickets = [ticket("D-1", "done"), ticket("D-2", "cancelled")];
    expect(progress(tickets, workflow)).toEqual({ done: 1, total: 1, percent: 100 });
  });

  test("epics and stories with children don't count, even when done", () => {
    const tickets = [
      ticket("D-1", "done"), // epic
      ticket("D-2", "done", { parent: "D-1" }), // story
      ticket("D-3", "todo", { parent: "D-2" }),
      ticket("D-4", "done", { parent: "D-2" }),
      ticket("D-5", "refined", { parent: "D-1" }),
    ];
    expect(progress(tickets, workflow)).toEqual({ done: 1, total: 3, percent: 33 });
  });

  test("a done epic whose children are all cancelled counts nothing", () => {
    const tickets = [ticket("D-1", "done"), ticket("D-2", "cancelled", { parent: "D-1" })];
    expect(progress(tickets, workflow)).toEqual({ done: 0, total: 0, percent: null });
  });

  test("rounds down, so 100% means everything is done", () => {
    const tickets = [...Array(200).keys()].map((i) =>
      ticket(`D-${i + 1}`, i === 0 ? "todo" : "done"),
    );
    expect(progress(tickets, workflow).percent).toBe(99);
  });

  test("no tickets: no percentage", () => {
    expect(progress([], workflow)).toEqual({ done: 0, total: 0, percent: null });
  });

  test("uses the workflow's categories, not state names", () => {
    const custom = {
      states: [
        { id: "open", name: "Open", category: "todo" as const },
        { id: "shipped", name: "Shipped", category: "done" as const },
        { id: "done", name: "Dropped", category: "cancelled" as const },
      ],
    };
    const tickets = [ticket("D-1", "shipped"), ticket("D-2", "open"), ticket("D-3", "done")];
    expect(progress(tickets, custom)).toEqual({ done: 1, total: 2, percent: 50 });
  });

  test("a ticket in a state the workflow doesn't have counts as not done", () => {
    const tickets = [ticket("D-1", "done"), ticket("D-2", "gone")];
    expect(progress(tickets, workflow)).toEqual({ done: 1, total: 2, percent: 50 });
  });
});

describe("⚑ inboxCount", () => {
  test("counts the project's open inbox items only", () => {
    // An update item has no project (§4.6): no project's row counts it.
    const inbox = [
      { project: "dash" },
      { project: "dash" },
      { project: "infra" },
      { project: null },
    ];
    expect(inboxCount("dash", inbox)).toBe(2);
    expect(inboxCount("gateway", inbox)).toBe(0);
  });
});

describe("● runningCount", () => {
  test("counts the project's unfinished runs of every kind", () => {
    const runs = [
      run("D-1", "starting"),
      run("D-2", "working"),
      run("D-3", "blocked"),
      run(null, "working"), // a planning run
      run("D-4", "submitted"),
      run("D-5", "failed"),
      run("D-6", "stopped"),
      run("D-7", "cancelled"),
      run("I-1", "working", "infra"),
    ];
    expect(runningCount("dash", runs)).toBe(4);
  });
});

describe("⛔ blockedTickets", () => {
  test("an active ticket whose dependency isn't done", () => {
    const tickets = [
      ticket("D-1", "in_progress", { depends_on: ["D-2"] }),
      ticket("D-2", "refined"),
      ticket("D-3", "in_progress", { depends_on: ["D-4"] }),
      ticket("D-4", "done"),
    ];
    expect(keys(blockedTickets("dash", tickets, workflow, []))).toEqual(["D-1"]);
  });

  test("only active states count for dependencies", () => {
    const tickets = [
      ticket("D-1", "refined", { depends_on: ["D-9"] }),
      ticket("D-2", "agent_review", { depends_on: ["D-9"] }),
      ticket("D-3", "done", { depends_on: ["D-9"] }),
      ticket("D-9", "todo"),
    ];
    expect(blockedTickets("dash", tickets, workflow, [])).toEqual([]);
  });

  test("a cancelled dependency isn't done, so it still blocks", () => {
    const tickets = [
      ticket("D-1", "in_progress", { depends_on: ["D-2"] }),
      ticket("D-2", "cancelled"),
    ];
    expect(keys(blockedTickets("dash", tickets, workflow, []))).toEqual(["D-1"]);
  });

  test("a dependency on an unknown ticket isn't done, so it blocks", () => {
    const tickets = [
      ticket("D-1", "in_progress", { depends_on: ["D-99"] }),
      ticket("D-2", "refined", { depends_on: ["D-99"] }),
    ];
    expect(keys(blockedTickets("dash", tickets, workflow, []))).toEqual(["D-1"]);
  });

  test("a ticket whose run is blocked, in any state", () => {
    const tickets = [
      ticket("D-1", "in_progress"),
      ticket("D-2", "agent_review"),
      ticket("D-3", "in_progress"),
    ];
    const runs = [run("D-1", "blocked"), run("D-2", "blocked"), run("D-3", "working")];
    expect(keys(blockedTickets("dash", tickets, workflow, runs))).toEqual(["D-1", "D-2"]);
  });

  test("runs of other projects and finished runs are ignored", () => {
    const tickets = [ticket("D-1", "in_progress")];
    const runs = [run("D-1", "blocked", "infra"), run("D-1", "stopped")];
    expect(blockedTickets("dash", tickets, workflow, runs)).toEqual([]);
  });

  test("a ticket blocked both ways counts once", () => {
    const tickets = [ticket("D-1", "in_progress", { depends_on: ["D-2"] }), ticket("D-2", "todo")];
    const runs = [run("D-1", "blocked"), run("D-1", "blocked")];
    expect(keys(blockedTickets("dash", tickets, workflow, runs))).toEqual(["D-1"]);
  });

  test("an active epic waiting on a dependency counts", () => {
    const tickets = [
      ticket("D-1", "in_progress", { depends_on: ["D-3"] }),
      ticket("D-2", "in_progress", { parent: "D-1" }),
      ticket("D-3", "todo"),
    ];
    expect(keys(blockedTickets("dash", tickets, workflow, []))).toEqual(["D-1"]);
  });
});

describe("⏲ nextScheduledRun", () => {
  const now = new Date("2026-11-30T12:00:00Z");
  const at: Record<string, string | null> = {
    weekly: "2026-12-07T05:00:00Z",
    daily: "2026-12-01T05:00:00Z",
    never: null,
  };
  const nextRunOf = (s: MetricsSchedule) => {
    const value = at[s.id];
    return value == null ? null : new Date(value);
  };

  test("the earliest next run of the enabled schedules", () => {
    const schedules = [{ id: "weekly" }, { id: "daily", enabled: true }, { id: "never" }];
    expect(nextScheduledRun(schedules, nextRunOf, now)).toEqual({
      schedule: "daily",
      at: "2026-12-01T05:00:00.000Z",
    });
  });

  test("disabled schedules are skipped; enabled is the default", () => {
    const schedules = [{ id: "weekly" }, { id: "daily", enabled: false }];
    expect(nextScheduledRun(schedules, nextRunOf, now)?.schedule).toBe("weekly");
  });

  test("none when there are no schedules or none will run", () => {
    expect(nextScheduledRun([], nextRunOf, now)).toBeNull();
    expect(nextScheduledRun([{ id: "never" }], nextRunOf, now)).toBeNull();
  });

  test("passes `now` through and breaks ties by id", () => {
    const seen: Date[] = [];
    const same = (_: MetricsSchedule, n: Date) => {
      seen.push(n);
      return new Date("2026-12-01T00:00:00Z");
    };
    expect(nextScheduledRun([{ id: "b" }, { id: "a" }], same, now)?.schedule).toBe("a");
    expect(seen).toEqual([now, now]);
  });
});

describe("pulseState", () => {
  test("blocked > needs you > working > idle", () => {
    expect(pulseState({ blocked: 1, inbox: 3, running: 2 })).toBe("blocked");
    expect(pulseState({ blocked: 0, inbox: 3, running: 2 })).toBe("needs_you");
    expect(pulseState({ blocked: 0, inbox: 0, running: 2 })).toBe("working");
    expect(pulseState({ blocked: 0, inbox: 0, running: 0 })).toBe("idle");
  });

  test("each state has the theme colour the spec names", () => {
    expect(PULSE_STATE_COLOURS).toEqual({
      blocked: "blocked",
      needs_you: "done",
      working: "working",
      idle: "idle",
    });
  });
});

describe("pulseRow", () => {
  test("puts the columns together for one project", () => {
    const tickets = [
      ticket("D-1", "done"), // epic
      ticket("D-2", "done", { parent: "D-1" }),
      ticket("D-3", "in_progress", { parent: "D-1", depends_on: ["D-4"] }),
      ticket("D-4", "refined", { parent: "D-1" }),
      ticket("D-5", "cancelled", { parent: "D-1" }),
    ];
    const row = pulseRow({
      project: "dash",
      workflow,
      tickets,
      runs: [run("D-3", "working"), run("I-1", "blocked", "infra")],
      inbox: [{ project: "dash" }, { project: "infra" }],
      schedules: [{ id: "weekly" }],
      nextRunOf: () => new Date("2026-12-07T05:00:00Z"),
      now: new Date("2026-11-30T12:00:00Z"),
    });
    expect(row).toEqual({
      project: "dash",
      progress: { done: 1, total: 3, percent: 33 },
      inbox: 1,
      running: 1,
      blocked: 1,
      next_run: { schedule: "weekly", at: "2026-12-07T05:00:00.000Z" },
      state: "blocked",
    });
  });

  test("an empty project is idle", () => {
    const row = pulseRow({
      project: "gateway",
      workflow,
      tickets: [],
      runs: [],
      inbox: [],
      schedules: [],
      nextRunOf: () => null,
      now: new Date(),
    });
    expect(row).toEqual({
      project: "gateway",
      progress: { done: 0, total: 0, percent: null },
      inbox: 0,
      running: 0,
      blocked: 0,
      next_run: null,
      state: "idle",
    });
  });
});
