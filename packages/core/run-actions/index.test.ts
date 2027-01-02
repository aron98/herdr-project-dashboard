import { describe, expect, test } from "bun:test";
import type { Run } from "../model/run.ts";
import {
  asksFirst,
  inboxRunActions,
  latestImplementationRun,
  RUN_ACTIONS,
  runActionDone,
  runActionFailed,
  runActionPath,
  runActionQuestion,
  runOfKey,
  runTabActions,
  runTabOffer,
} from "./index.ts";

function run(over: Partial<Run>): Run {
  return {
    id: "r_1",
    kind: "implement",
    project: "dash",
    ticket: "DASH-4",
    profile: "implementer",
    node: "gpu-box",
    terminal: "gpu-box/t1",
    worktree: "/w",
    branch: "dash-4",
    state: "stopped",
    started_at: "2026-12-01T10:00:00.000Z",
    ended_at: "2026-12-01T11:00:00.000Z",
    ...over,
  } as Run;
}

describe("inboxRunActions", () => {
  const impl = {
    ticket: "DASH-4",
    run: "r_1",
    run_kind: "implement",
    state_category: "active",
  } as const;
  test("an implementation run's stopped item offers restart, take over and cancel", () => {
    expect(inboxRunActions({ kind: "agent_stopped", ...impl })).toEqual([
      "restart",
      "take-over",
      "cancel",
    ]);
  });
  test("a ticket that waits for the person's acceptance isn't restarted (§14.7)", () => {
    // Nor is anything in a paused project (§7.1).
    expect(inboxRunActions({ kind: "agent_stopped", ...impl, paused: true })).toEqual([
      "take-over",
      "cancel",
    ]);
    expect(inboxRunActions({ kind: "agent_stopped", ...impl, awaits_acceptance: true })).toEqual([
      "take-over",
      "cancel",
    ]);
  });
  test("an implementation run's blocked item offers take over and cancel", () => {
    expect(inboxRunActions({ kind: "agent_blocked", ...impl })).toEqual(["take-over", "cancel"]);
  });
  test("an implementation run's item offers cancel only while its ticket isn't in an active state", () => {
    for (const kind of ["agent_stopped", "agent_blocked"] as const) {
      for (const state_category of [
        "todo",
        "review",
        "done",
        "cancelled",
        null,
        undefined,
      ] as const) {
        expect(inboxRunActions({ kind, ...impl, state_category })).toEqual(["cancel"]);
      }
    }
  });
  test("a review run's item offers cancel only", () => {
    for (const kind of ["agent_stopped", "agent_blocked"] as const) {
      expect(inboxRunActions({ kind, ...impl, run_kind: "review" })).toEqual(["cancel"]);
    }
  });
  test("a planning run's item offers cancel only", () => {
    expect(
      inboxRunActions({ kind: "agent_stopped", ticket: null, run: "r_1", run_kind: "plan" }),
    ).toEqual(["cancel"]);
    expect(inboxRunActions({ kind: "agent_blocked", ticket: null, run: "r_1" })).toEqual([
      "cancel",
    ]);
  });
  test("a stopped review or planning run the engine can restart offers that too (§7.8)", () => {
    const review = { ...impl, run_kind: "review", state_category: "review" } as const;
    const plan = { ticket: null, run: "r_1", run_kind: "plan" } as const;
    for (const run of [review, plan]) {
      const item = { ...run, restartable: true };
      expect(inboxRunActions({ kind: "agent_stopped", ...item })).toEqual(["restart", "cancel"]);
      expect(inboxRunActions({ kind: "agent_blocked", ...item })).toEqual(["cancel"]);
    }
  });
  test("an item that doesn't say its run's kind offers cancel only", () => {
    expect(inboxRunActions({ kind: "agent_stopped", ticket: "DASH-4", run: "r_1" })).toEqual([
      "cancel",
    ]);
  });
  test("other kinds, and items without a run, offer nothing", () => {
    expect(inboxRunActions({ kind: "human_review", ...impl })).toEqual([]);
    expect(inboxRunActions({ kind: "agent_stopped", ticket: "DASH-4" })).toEqual([]);
    expect(inboxRunActions({ kind: "agent_stopped", ...impl, run: null })).toEqual([]);
  });
});

describe("latestImplementationRun and runTabActions", () => {
  const first = run({ id: "r_1", started_at: "2026-12-01T10:00:00.000Z" });
  const second = run({ id: "r_2", started_at: "2026-12-01T12:00:00.000Z" });
  const review = run({ id: "r_3", kind: "review", started_at: "2026-12-01T13:00:00.000Z" });

  test("the latest implementation run, whatever the order, other kinds left out", () => {
    expect(latestImplementationRun([second, review, first])?.id).toBe("r_2");
    expect(latestImplementationRun([review])).toBeUndefined();
    expect(latestImplementationRun([])).toBeUndefined();
  });

  test("on a tie in started_at, the greater id, whatever the order", () => {
    const a = run({ id: "r_a", started_at: "2026-12-01T12:00:00.000Z" });
    const b = run({ id: "r_b", started_at: "2026-12-01T12:00:00.000Z" });
    expect(latestImplementationRun([a, b])?.id).toBe("r_b");
    expect(latestImplementationRun([b, a])?.id).toBe("r_b");
  });

  test("only the latest implementation run offers actions", () => {
    const latest = latestImplementationRun([first, second, review]);
    expect(runTabActions(second, latest, true)).toEqual([...RUN_ACTIONS]);
    expect(runTabActions(first, latest, true)).toEqual([]);
    expect(runTabActions(review, latest, true)).toEqual([]);
  });

  test("out of an active state, only cancel", () => {
    for (const state of ["working", "stopped", "failed"] as const) {
      const r = run({ state });
      expect(runTabActions(r, r, false)).toEqual(["cancel"]);
    }
    const done = run({ state: "submitted" });
    expect(runTabActions(done, done, false)).toEqual([]);
  });

  test("by state: under way or stopped, yes; starting, submitted or cancelled, no", () => {
    for (const state of ["working", "blocked", "stopped", "failed"] as const) {
      const r = run({ state });
      expect(runTabActions(r, r, true)).toEqual([...RUN_ACTIONS]);
    }
    for (const state of ["submitted", "cancelled", "starting"] as const) {
      const r = run({ state });
      expect(runTabActions(r, r, true)).toEqual([]);
    }
    for (const state of ["working", "blocked", "starting"] as const) {
      const noTerminal = run({ state, terminal: null });
      expect(runTabActions(noTerminal, noTerminal, true)).toEqual([]);
    }
  });

  test("a run that failed or stopped before it got a terminal offers them all, as the inbox does", () => {
    for (const state of ["failed", "stopped"] as const) {
      const r = run({ state, terminal: null });
      expect(runTabActions(r, r, true)).toEqual([...RUN_ACTIONS]);
      expect(runTabActions(r, r, false)).toEqual(["cancel"]);
    }
    const failed = run({ state: "failed", terminal: null });
    expect(
      inboxRunActions({
        kind: "agent_stopped",
        ticket: "DASH-4",
        run: failed.id,
        run_kind: "implement",
        state_category: "active",
      }),
    ).toEqual(runTabActions(failed, failed, true));
  });
});

describe("runTabOffer: while the workflow loads, and when it can't", () => {
  const latest = run({ state: "failed" });

  test("once loaded, the same as runTabActions, with no note", () => {
    expect(runTabOffer(latest, latest, true)).toEqual({
      actions: [...RUN_ACTIONS],
      note: null,
      error: false,
    });
    expect(runTabOffer(latest, latest, false).actions).toEqual(["cancel"]);
  });

  test("a ticket that waits for the person's acceptance: no Restart, and why (§14.7)", () => {
    const offer = runTabOffer(latest, latest, true, null, { from_outside: "waiting" });
    expect(offer.actions).toEqual(["take-over", "cancel"]);
    expect(offer.note).toContain("once you accept the ticket");
    expect(runTabOffer(latest, latest, true, null, { from_outside: "accepted" })).toEqual({
      actions: [...RUN_ACTIONS],
      note: null,
      error: false,
    });
    // Nothing to restart anyway: nothing to explain.
    expect(runTabOffer(latest, latest, false, null, { from_outside: "waiting" }).note).toBeNull();
  });

  test("loading: no action yet, and a line that says so", () => {
    expect(runTabOffer(latest, latest, null)).toEqual({
      actions: [],
      note: "Loading the project's workflow…",
      error: false,
    });
  });

  test("failed: only Cancel run, and why", () => {
    expect(runTabOffer(latest, latest, null, "The engine can't be reached.")).toEqual({
      actions: ["cancel"],
      note: "The engine can't be reached. Restart and Take over show once the project's workflow loads.",
      error: true,
    });
  });

  test("a run that offers nothing says nothing, loaded or not", () => {
    const done = run({ state: "submitted" });
    const older = run({ id: "r_0" });
    for (const r of [done, older]) {
      expect(runTabOffer(r, done, null)).toEqual({ actions: [], note: null, error: false });
      expect(runTabOffer(r, done, null, "boom").note).toBeNull();
    }
  });
});

test("paths and questions", () => {
  expect(runActionPath("r_1", "take-over")).toBe("/v1/runs/r_1/take-over");
  expect(runActionPath("a/b", "restart")).toBe("/v1/runs/a%2Fb/restart");
  expect(asksFirst("restart")).toBe(false);
  expect(asksFirst("take-over")).toBe(true);
  expect(asksFirst("cancel")).toBe(true);
  expect(runActionQuestion("take-over", "DASH-4", true)).toMatchObject({
    keep: "Keep the agent",
    act: "Take over",
  });
  expect(runActionQuestion("cancel", "DASH-4", true).text).toBe(
    "Cancel the run of DASH-4? Its agent is ended and the run is cancelled; the ticket stays where it is.",
  );
  // A planning run has no ticket.
  expect(runActionQuestion("cancel", "dash planning", false).text).toBe(
    "Cancel the run of dash planning? Its agent is ended and the run is cancelled.",
  );
});

describe("runActionDone", () => {
  test("restart names the new run and its node, or why it didn't start", () => {
    expect(runActionDone("restart", "DASH-4", { run: { id: "r_9", node: "gpu-box" } })).toEqual({
      text: "Restarted DASH-4: a new run r_9 started on gpu-box.",
      error: false,
    });
    expect(
      runActionDone("restart", "DASH-4", { run: { id: "r_9" }, error: "the node refused" }),
    ).toEqual({
      text: "Restarted DASH-4, but the new run r_9 didn't start: the node refused",
      error: true,
    });
  });
  test("take over names the state; cancel says so", () => {
    expect(runActionDone("take-over", "DASH-4", { ticket: { status: "refined" } }).text).toBe(
      "Took over DASH-4: it is in refined with agent: never, for you to work on.",
    );
    expect(runActionDone("cancel", "DASH-4", {}).text).toBe("Cancelled the run of DASH-4.");
  });
});

describe("runActionFailed", () => {
  test.each([
    ["restart", "not_restartable", "it can't be restarted"],
    ["take-over", "cannot_take_over", "it can't be taken over"],
    ["restart", "at_capacity", "there is no room for another agent now"],
    ["restart", "unknown_permission_set", "a permission set the config doesn't define"],
    ["cancel", "not_latest", "it is no longer the latest run"],
  ] as const)("%s refused with %s says why", (action, code, reason) => {
    const message = runActionFailed(action, "DASH-4", { code, message: "the engine's words" });
    expect(message.error).toBe(true);
    expect(message.text).toContain(reason);
    expect(message.text).toContain("the engine's words.");
    expect(message.text).toEndWith(`(${code})`);
  });
  test("an unknown error keeps its message", () => {
    expect(runActionFailed("take-over", "DASH-4", new Error("offline")).text).toBe(
      "Couldn't take over DASH-4. offline.",
    );
  });
});

describe("runTabOffer: a review run whose hand-off waits (§7.11)", () => {
  const waiting = {
    id: "r_review",
    kind: "review",
    state: "stopped",
    terminal: null,
    handoff_wait: { until: null },
  } as const;
  const latest = { id: "r_1" };

  test("offers Cancel run, whatever the ticket's state or while the workflow loads", () => {
    for (const active of [true, false, null]) {
      expect(runTabOffer(waiting, latest, active).actions).toEqual(["cancel"]);
    }
  });

  test("a stopped review run that doesn't wait offers nothing", () => {
    const { handoff_wait: _, ...over } = waiting;
    expect(runTabOffer(over, latest, true).actions).toEqual([]);
  });
});

describe("a review run that can be restarted (§7.8)", () => {
  const review = {
    id: "r_2",
    kind: "review",
    state: "stopped",
    terminal: "t2",
    started_at: "2026-12-01T13:00:00Z",
    restartable: true,
  } as const;
  const impl = {
    id: "r_1",
    kind: "implement",
    state: "submitted",
    started_at: "2026-12-01T12:00:00Z",
  } as const;

  test("the Runs tab offers Restart, and Cancel run unless it is cancelled already", () => {
    for (const active of [true, false, null]) {
      expect(runTabOffer(review, impl, active).actions).toEqual(["restart", "cancel"]);
      const cancelled = { ...review, state: "cancelled" } as const;
      expect(runTabOffer(cancelled, impl, active).actions).toEqual(["restart"]);
    }
  });

  test("its ticket's key stands for it, but not for take over", () => {
    expect(runOfKey([impl, review], "restart")?.id).toBe("r_2");
    expect(runOfKey([impl, review], "cancel")?.id).toBe("r_2");
    expect(runOfKey([impl, review], "take-over")?.id).toBe("r_1");
    // Cancelled already, it can only be restarted.
    const cancelled = { ...review, state: "cancelled" } as const;
    expect(runOfKey([impl, cancelled], "restart")?.id).toBe("r_2");
    expect(runOfKey([impl, cancelled], "cancel")?.id).toBe("r_1");
    const { restartable: _, ...over } = review;
    expect(runOfKey([impl, over], "restart")?.id).toBe("r_1");
  });
});
