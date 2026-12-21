import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { ACTORS } from "../model/common.ts";
import { HUMAN_REVIEW_POLICIES } from "../model/config.ts";
import { GUARDS, type Guard, type Workflow } from "../model/workflow.ts";
import { DEFAULT_WORKFLOW } from "./default.ts";
import {
  allowedTransitions,
  canTransition,
  checkGuard,
  notBeforePassed,
  type Requester,
  systemTransition,
  type TransitionCheck,
  type TransitionContext,
  type TransitionTicket,
} from "./transitions.ts";

const NOW = new Date("2026-12-05T10:00:00Z");
const human: Requester = { type: "human" };
const system: Requester = { type: "system" };
const agentOf = (ticket: string): Requester => ({ type: "agent", ticket });

function context(overrides: Partial<TransitionContext> = {}): TransitionContext {
  const statuses: Record<string, string> = { "DASH-1": "done", "DASH-2": "in_progress" };
  return {
    workflow: DEFAULT_WORKFLOW,
    now: NOW,
    timezone: "UTC",
    statusOf: (key) => statuses[key],
    capacity: true,
    maxRounds: 3,
    humanReview: "risk",
    ...overrides,
  };
}

function ticket(overrides: Partial<TransitionTicket> = {}): TransitionTicket {
  return { key: "DASH-42", status: "refined", ...overrides };
}

function reasons(check: TransitionCheck) {
  expect(check.allowed).toBe(false);
  return check.allowed ? [] : check.reasons;
}

/** A workflow with one transition from `open` to `closed`, guarded by `guard`. */
function guarded(guard: Guard, actor: Requester["type"] = "human"): Workflow {
  return {
    states: [
      { id: "open", name: "Open", category: "todo" },
      { id: "closed", name: "Closed", category: "done" },
    ],
    transitions: [{ from: "open", to: "closed", actor: [actor], guards: [guard] }],
  };
}

/** Checks `guard` alone, through `canTransition`, for a ticket in `open`. */
function viaTransition(
  guard: Guard,
  t: Partial<TransitionTicket>,
  ctx: Partial<TransitionContext>,
): TransitionCheck {
  return canTransition(
    ticket({ status: "open", ...t }),
    "closed",
    human,
    context({ workflow: guarded(guard), ...ctx }),
  );
}

describe("canTransition: actors", () => {
  test("a human takes a human transition", () => {
    const check = canTransition(ticket({ status: "todo" }), "refined", human, context());
    expect(check).toEqual({
      allowed: true,
      transition: { from: "todo", to: "refined", actor: ["human"] },
    });
  });

  test("an agent can't take a human transition, even on its own ticket", () => {
    const check = canTransition(
      ticket({ status: "todo" }),
      "refined",
      agentOf("DASH-42"),
      context(),
    );
    expect(reasons(check)).toEqual([
      { code: "actor_not_allowed", message: "todo → refined is for human, not agent" },
    ]);
  });

  test("the system can't take a human transition", () => {
    const check = canTransition(ticket({ status: "human_review" }), "merging", system, context());
    expect(reasons(check).map((r) => r.code)).toEqual(["actor_not_allowed"]);
  });

  test("an agent takes an agent transition for its own ticket", () => {
    const t = ticket({ status: "in_progress" });
    const ctx = context({ submission: { commits: 2 } });
    expect(canTransition(t, "agent_review", agentOf("DASH-42"), ctx).allowed).toBe(true);
  });

  test("an agent can't move another ticket", () => {
    const t = ticket({ status: "in_progress" });
    const ctx = context({ submission: { commits: 2 } });
    expect(reasons(canTransition(t, "agent_review", agentOf("DASH-7"), ctx))).toEqual([
      { code: "not_own_ticket", message: "an agent can only move its own ticket (DASH-7)" },
    ]);
  });

  test("a human can't take an agent-only transition", () => {
    const t = ticket({ status: "in_progress" });
    const check = canTransition(t, "agent_review", human, context({ submission: { commits: 1 } }));
    expect(reasons(check)).toEqual([
      { code: "actor_not_allowed", message: "in_progress → agent_review is for agent, not human" },
    ]);
  });

  test("the system takes a system transition; a human and an agent can't", () => {
    const t = ticket({ status: "agent_review" });
    const ctx = context({ review: { verdict: "reject", risk: "med", round: 1 } });
    expect(canTransition(t, "in_progress", system, ctx).allowed).toBe(true);
    expect(reasons(canTransition(t, "in_progress", human, ctx)).map((r) => r.code)).toEqual([
      "actor_not_allowed",
    ]);
    expect(
      reasons(canTransition(t, "in_progress", agentOf("DASH-42"), ctx)).map((r) => r.code),
    ).toEqual(["actor_not_allowed"]);
  });

  test("a transition for several actors allows each of them", () => {
    const t = ticket({ depends_on: ["DASH-1"] });
    expect(canTransition(t, "in_progress", human, context()).allowed).toBe(true);
    expect(canTransition(t, "in_progress", agentOf("DASH-42"), context()).allowed).toBe(true);
    expect(canTransition(t, "in_progress", system, context()).allowed).toBe(false);
  });
});

describe("canTransition: states", () => {
  test("no transition between the states", () => {
    expect(reasons(canTransition(ticket({ status: "todo" }), "triage", human, context()))).toEqual([
      { code: "no_transition", message: "no transition from todo to triage" },
    ]);
  });

  test("the target state doesn't exist", () => {
    expect(reasons(canTransition(ticket(), "limbo", human, context()))).toEqual([
      { code: "unknown_state", message: "state limbo doesn't exist" },
    ]);
  });

  test("the ticket's state doesn't exist", () => {
    const check = canTransition(ticket({ status: "limbo" }), "done", human, context());
    expect(reasons(check).map((r) => r.code)).toEqual(["unknown_state"]);
  });

  test("a move to the ticket's own state isn't a transition", () => {
    expect(reasons(canTransition(ticket(), "refined", human, context()))).toEqual([
      { code: "same_state", message: "DASH-42 is already in refined" },
    ]);
  });
});

describe('canTransition: from = "*"', () => {
  const workflow: Workflow = {
    states: [
      { id: "open", name: "Open", category: "todo" },
      { id: "doing", name: "Doing", category: "active" },
      { id: "closed", name: "Closed", category: "done" },
      { id: "dropped", name: "Dropped", category: "cancelled" },
    ],
    transitions: [
      { from: "open", to: "doing", actor: ["human"] },
      { from: "doing", to: "closed", actor: ["human"] },
      { from: "*", to: "dropped", actor: ["human"] },
      { from: "*", to: "open", actor: ["system"], guards: ["agent_allowed"] },
    ],
  };
  const ctx = context({ workflow });

  test("applies from every state", () => {
    for (const status of ["open", "doing", "closed"]) {
      const check = canTransition(ticket({ status }), "dropped", human, ctx);
      expect(check).toEqual({
        allowed: true,
        transition: { from: "*", to: "dropped", actor: ["human"] },
      });
    }
  });

  test("not to the state the ticket is already in", () => {
    const check = canTransition(ticket({ status: "dropped" }), "dropped", human, ctx);
    expect(reasons(check).map((r) => r.code)).toEqual(["same_state"]);
  });

  test("still checks its actor and guards", () => {
    const t = ticket({ status: "closed", agent: "never" });
    expect(reasons(canTransition(t, "open", human, ctx)).map((r) => r.code)).toEqual([
      "actor_not_allowed",
    ]);
    expect(reasons(canTransition(t, "open", system, ctx))).toEqual([
      {
        code: "guard_failed",
        guard: "agent_allowed",
        message: "the ticket is set to agent: never",
      },
    ]);
    expect(canTransition({ ...t, agent: "auto" }, "open", system, ctx).allowed).toBe(true);
  });

  test("a specific transition and a * one to the same state: either may allow it", () => {
    const both: Workflow = {
      ...workflow,
      transitions: [
        { from: "open", to: "closed", actor: ["human"], guards: ["deps_done"] },
        { from: "*", to: "closed", actor: ["system"] },
      ],
    };
    const t = ticket({ status: "open", depends_on: ["DASH-2"] });
    const c = context({ workflow: both });
    expect(canTransition(t, "closed", system, c)).toEqual({
      allowed: true,
      transition: { from: "*", to: "closed", actor: ["system"] },
    });
    expect(reasons(canTransition(t, "closed", human, c))).toEqual([
      { code: "guard_failed", guard: "deps_done", message: "waiting for DASH-2" },
      { code: "actor_not_allowed", message: "open → closed is for system, not human" },
    ]);
  });
});

describe("canTransition: guards", () => {
  test("reports every failing guard of the transition", () => {
    const t = ticket({ depends_on: ["DASH-2"], not_before: "2026-12-24" });
    const check = canTransition(
      t,
      "in_progress",
      human,
      context({ capacity: "max_agents 3 reached" }),
    );
    expect(reasons(check)).toEqual([
      { code: "guard_failed", guard: "deps_done", message: "waiting for DASH-2" },
      { code: "guard_failed", guard: "not_before_passed", message: "not before 2026-12-24" },
      { code: "guard_failed", guard: "capacity", message: "max_agents 3 reached" },
    ]);
  });

  test("an or of two transitions: either one's guards allow it", () => {
    // agent_review → human_review: review_passed + not_auto_done_allowed, or review_exhausted.
    const t = ticket({ status: "agent_review" });
    const passedMed = context({ review: { verdict: "pass", risk: "med", round: 1 } });
    const exhausted = context({ review: { verdict: "reject", risk: "low", round: 3 } });
    const passedLow = context({ review: { verdict: "pass", risk: "low", round: 1 } });
    expect(canTransition(t, "human_review", system, passedMed)).toMatchObject({
      allowed: true,
      transition: { guards: ["review_passed", "not_auto_done_allowed"] },
    });
    expect(canTransition(t, "human_review", system, exhausted)).toMatchObject({
      allowed: true,
      transition: { guards: ["review_exhausted"] },
    });
    expect(reasons(canTransition(t, "human_review", system, passedLow))).toEqual([
      {
        code: "guard_failed",
        guard: "not_auto_done_allowed",
        message: "the project's review policy closes the ticket itself",
      },
      {
        code: "guard_failed",
        guard: "review_exhausted",
        message: "the latest review wasn't a reject",
      },
    ]);
  });

  test("deps_done", () => {
    // DASH-1 is closed (a done state), DASH-2 open; DASH-99 doesn't exist.
    const statuses: Record<string, string> = { "DASH-1": "closed", "DASH-2": "open" };
    const statusOf = (key: string) => statuses[key];
    const done = (deps?: string[]) =>
      viaTransition("deps_done", { depends_on: deps }, { statusOf });
    expect(done(undefined).allowed).toBe(true);
    expect(done([]).allowed).toBe(true);
    expect(done(["DASH-1"]).allowed).toBe(true);
    expect(reasons(done(["DASH-1", "DASH-2", "DASH-99"]))).toEqual([
      { code: "guard_failed", guard: "deps_done", message: "waiting for DASH-2, DASH-99" },
    ]);
    // "Done" is the category of the workflow's state, not the state's id.
    const named = viaTransition(
      "deps_done",
      { depends_on: ["DASH-1"] },
      { statusOf: () => "done" },
    );
    expect(reasons(named)[0]?.message).toBe("waiting for DASH-1");
  });

  test("not_before_passed", () => {
    const check = (not_before: string | null | undefined) =>
      viaTransition("not_before_passed", { not_before }, {}).allowed;
    expect(check(undefined)).toBe(true);
    expect(check(null)).toBe(true);
    expect(check("2026-12-04")).toBe(true);
    expect(check("2026-12-05")).toBe(true);
    expect(check("2026-12-06")).toBe(false);
    expect(check("2026-12-05T09:59:59Z")).toBe(true);
    expect(check("2026-12-05T10:00:00Z")).toBe(true);
    expect(check("2026-12-05T10:00:01Z")).toBe(false);
    expect(check("2026-12-05T11:30:00+02:00")).toBe(true);
    expect(reasons(viaTransition("not_before_passed", { not_before: "2027-01-01" }, {}))).toEqual([
      { code: "guard_failed", guard: "not_before_passed", message: "not before 2027-01-01" },
    ]);
  });

  test("not_before_passed reads a date in the given time zone", () => {
    const late = new Date("2026-12-05T23:30:00Z");
    expect(notBeforePassed("2026-12-06", late, "UTC")).toBe(false);
    expect(notBeforePassed("2026-12-06", late, "Europe/Berlin")).toBe(true);
    expect(
      notBeforePassed("2026-12-05", new Date("2026-12-05T03:00:00Z"), "America/New_York"),
    ).toBe(false);
  });

  test("not_before_passed reads a date in the host's time zone by default", () => {
    const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
    // Around every date boundary of the day, the default agrees with the host zone.
    for (let hour = 0; hour < 48; hour++) {
      const now = new Date(Date.UTC(2026, 11, 4, hour, 30));
      expect(notBeforePassed("2026-12-05", now)).toBe(notBeforePassed("2026-12-05", now, host));
    }
    const ctx = context({ timezone: undefined });
    expect(checkGuard("not_before_passed", ticket({ not_before: "2026-12-05" }), ctx)).toBe(
      notBeforePassed("2026-12-05", NOW, host) || "not before 2026-12-05",
    );
  });

  test("capacity", () => {
    expect(viaTransition("capacity", {}, { capacity: true }).allowed).toBe(true);
    expect(reasons(viaTransition("capacity", {}, { capacity: "node gpu-box is full" }))).toEqual([
      { code: "guard_failed", guard: "capacity", message: "node gpu-box is full" },
    ]);
  });

  test("has_submission", () => {
    const check = (submission: TransitionContext["submission"]) =>
      viaTransition("has_submission", {}, { submission });
    expect(check({ commits: 1 }).allowed).toBe(true);
    expect(reasons(check({ commits: 0 }))[0]?.message).toBe(
      "the submitted branch has no commits beyond the base",
    );
    expect(reasons(check(null))[0]?.message).toBe("the run hasn't submitted");
    expect(reasons(check(undefined))[0]?.message).toBe("the run hasn't submitted");
  });

  test("review_passed", () => {
    const check = (review: TransitionContext["review"]) =>
      viaTransition("review_passed", {}, { review });
    expect(check({ verdict: "pass", risk: "high", round: 1 }).allowed).toBe(true);
    expect(reasons(check({ verdict: "reject", risk: "low", round: 1 }))[0]?.message).toBe(
      "the latest review didn't pass",
    );
    expect(reasons(check(undefined))[0]?.message).toBe("the ticket has no review");
  });

  test("review_failed: a reject with rounds left", () => {
    const check = (review: TransitionContext["review"], maxRounds = 3) =>
      viaTransition("review_failed", {}, { review, maxRounds });
    expect(check({ verdict: "reject", risk: "med", round: 1 }).allowed).toBe(true);
    expect(check({ verdict: "reject", risk: "med", round: 2 }).allowed).toBe(true);
    expect(reasons(check({ verdict: "reject", risk: "med", round: 3 }))[0]?.message).toBe(
      "no review rounds left (3)",
    );
    expect(check({ verdict: "reject", risk: "med", round: 3 }, 5).allowed).toBe(true);
    expect(reasons(check({ verdict: "pass", risk: "med", round: 1 }))[0]?.message).toBe(
      "the latest review wasn't a reject",
    );
    expect(reasons(check(null))[0]?.message).toBe("the ticket has no review");
  });

  test("review_exhausted: a reject with no rounds left", () => {
    const check = (review: TransitionContext["review"], maxRounds = 3) =>
      viaTransition("review_exhausted", {}, { review, maxRounds });
    expect(check({ verdict: "reject", risk: "med", round: 3 }).allowed).toBe(true);
    expect(check({ verdict: "reject", risk: "med", round: 1 }, 1).allowed).toBe(true);
    expect(reasons(check({ verdict: "reject", risk: "med", round: 2 }))[0]?.message).toBe(
      "review rounds are left",
    );
    expect(reasons(check({ verdict: "pass", risk: "med", round: 3 }))[0]?.message).toBe(
      "the latest review wasn't a reject",
    );
    expect(reasons(check(undefined))[0]?.message).toBe("the ticket has no review");
  });

  test("low_risk and not_low_risk", () => {
    const cases = [
      { review: { verdict: "pass", risk: "low", round: 1 }, risk: undefined, low: true },
      { review: { verdict: "pass", risk: "low", round: 1 }, risk: null, low: true },
      { review: { verdict: "pass", risk: "low", round: 1 }, risk: "low", low: true },
      {
        review: { verdict: "pass", risk: "low", round: 1 },
        risk: "med",
        low: false,
        why: "the ticket's risk is med",
      },
      {
        review: { verdict: "pass", risk: "low", round: 1 },
        risk: "high",
        low: false,
        why: "the ticket's risk is high",
      },
      {
        review: { verdict: "pass", risk: "med", round: 1 },
        risk: "low",
        low: false,
        why: "the review's risk is med",
      },
      { review: undefined, risk: "low", low: false, why: "the ticket has no review" },
    ] as const;
    for (const c of cases) {
      const low = viaTransition("low_risk", { risk: c.risk }, { review: c.review });
      const notLow = viaTransition("not_low_risk", { risk: c.risk }, { review: c.review });
      expect(low.allowed).toBe(c.low);
      expect(notLow.allowed).toBe(!c.low);
      if ("why" in c) expect(reasons(low)[0]?.message).toBe(c.why);
      else expect(reasons(notLow)[0]?.message).toBe("the review and the ticket are low risk");
    }
  });

  test("auto_done_allowed follows the project's human review policy (§8.4)", () => {
    const low = { review: { verdict: "pass", risk: "low", round: 1 } } as const;
    const med = { review: { verdict: "pass", risk: "med", round: 1 } } as const;
    const check = (
      humanReview: TransitionContext["humanReview"],
      extra: Partial<TransitionContext>,
      t: Partial<TransitionTicket> = {},
    ) => viaTransition("auto_done_allowed", t, { humanReview, ...extra });
    // `never`: whatever the risk.
    expect(check("never", low).allowed).toBe(true);
    expect(check("never", med).allowed).toBe(true);
    // `risk`: only when the review and the ticket are low risk.
    expect(check("risk", low).allowed).toBe(true);
    expect(reasons(check("risk", med))).toEqual([
      {
        code: "guard_failed",
        guard: "auto_done_allowed",
        message: "the project's review policy asks for a human review: the review's risk is med",
      },
    ]);
    expect(reasons(check("risk", low, { risk: "high" }))).toEqual([
      {
        code: "guard_failed",
        guard: "auto_done_allowed",
        message: "the project's review policy asks for a human review: the ticket's risk is high",
      },
    ]);
    // `always`: never.
    expect(reasons(check("always", low))).toEqual([
      {
        code: "guard_failed",
        guard: "auto_done_allowed",
        message: "the project's review policy always asks for a human review",
      },
    ]);
  });

  test("not_auto_done_allowed is its negation", () => {
    const low = { review: { verdict: "pass", risk: "low", round: 1 } } as const;
    const high = { review: { verdict: "pass", risk: "high", round: 1 } } as const;
    const check = (
      humanReview: TransitionContext["humanReview"],
      extra: Partial<TransitionContext>,
    ) => viaTransition("not_auto_done_allowed", {}, { humanReview, ...extra }).allowed;
    expect(check("never", high)).toBe(false);
    expect(check("risk", low)).toBe(false);
    expect(check("risk", high)).toBe(true);
    expect(check("always", low)).toBe(true);
    expect(reasons(viaTransition("not_auto_done_allowed", {}, { humanReview: "never" }))).toEqual([
      {
        code: "guard_failed",
        guard: "not_auto_done_allowed",
        message: "the project's review policy closes the ticket itself",
      },
    ]);
  });

  test("agent_allowed", () => {
    expect(viaTransition("agent_allowed", {}, {}).allowed).toBe(true);
    expect(viaTransition("agent_allowed", { agent: "auto" }, {}).allowed).toBe(true);
    expect(reasons(viaTransition("agent_allowed", { agent: "never" }, {}))).toEqual([
      {
        code: "guard_failed",
        guard: "agent_allowed",
        message: "the ticket is set to agent: never",
      },
    ]);
  });

  test("integrated: under pr, once the pull request merged; always otherwise", () => {
    const pr = (facts: Partial<NonNullable<TransitionContext["integration"]>>) => ({
      integration: { pr: true, mergedAt: null, closedAt: null, enteredAt: null, ...facts },
    });
    expect(viaTransition("integrated", {}, {}).allowed).toBe(true);
    expect(
      viaTransition("integrated", {}, { integration: { ...pr({}).integration, pr: false } })
        .allowed,
    ).toBe(true);
    expect(reasons(viaTransition("integrated", {}, pr({})))).toEqual([
      { code: "guard_failed", guard: "integrated", message: "its pull request isn't merged yet" },
    ]);
    expect(viaTransition("integrated", {}, pr({ mergedAt: "2026-12-05T09:00:00Z" })).allowed).toBe(
      true,
    );
  });

  test("pr_merged: merged after the ticket entered its state, never in a cancelled one", () => {
    const facts = (mergedAt: string | null, enteredAt: string | null) => ({
      integration: { pr: true, mergedAt, closedAt: null, enteredAt },
    });
    expect(
      viaTransition("pr_merged", {}, facts("2026-12-05T09:00:00Z", "2026-12-05T08:00:00Z")).allowed,
    ).toBe(true);
    expect(reasons(viaTransition("pr_merged", {}, facts(null, null)))).toEqual([
      { code: "guard_failed", guard: "pr_merged", message: "its pull request isn't merged" },
    ]);
    expect(
      reasons(
        viaTransition("pr_merged", {}, facts("2026-12-05T07:00:00Z", "2026-12-05T08:00:00Z")),
      ),
    ).toEqual([
      {
        code: "guard_failed",
        guard: "pr_merged",
        message: "its pull request was merged before the ticket entered its state",
      },
    ]);
    expect(reasons(viaTransition("pr_merged", {}, {}))).toEqual([
      { code: "guard_failed", guard: "pr_merged", message: "the ticket follows no pull request" },
    ]);
    // A cancelled ticket stays cancelled (§8.5).
    const cancelled: Workflow = {
      states: [
        { id: "dropped", name: "Dropped", category: "cancelled" },
        { id: "closed", name: "Closed", category: "done" },
      ],
      transitions: [{ from: "*", to: "closed", actor: ["human"], guards: ["pr_merged"] }],
    };
    expect(
      reasons(
        canTransition(
          ticket({ status: "dropped" }),
          "closed",
          human,
          context({ workflow: cancelled, ...facts("2026-12-05T09:00:00Z", null) }),
        ),
      ),
    ).toEqual([
      { code: "guard_failed", guard: "pr_merged", message: "a cancelled ticket stays cancelled" },
    ]);
  });

  test("pr_closed: closed without merging after the ticket entered its state", () => {
    const facts = (closedAt: string | null, mergedAt: string | null = null) => ({
      integration: { pr: true, mergedAt, closedAt, enteredAt: "2026-12-05T08:00:00Z" },
    });
    expect(viaTransition("pr_closed", {}, facts("2026-12-05T09:00:00Z")).allowed).toBe(true);
    expect(reasons(viaTransition("pr_closed", {}, facts("2026-12-05T07:00:00Z")))).toEqual([
      {
        code: "guard_failed",
        guard: "pr_closed",
        message: "its pull request was closed before the ticket entered its state",
      },
    ]);
    expect(reasons(viaTransition("pr_closed", {}, facts(null)))).toEqual([
      {
        code: "guard_failed",
        guard: "pr_closed",
        message: "its pull request isn't closed without merging",
      },
    ]);
    expect(viaTransition("pr_closed", {}, {}).allowed).toBe(false);
  });

  test("pr_fix_needed: a fix request made after the ticket entered its state", () => {
    const facts = (fixAt: string | null) => ({
      integration: {
        pr: true,
        mergedAt: null,
        closedAt: null,
        enteredAt: "2026-12-05T08:00:00Z",
        fixAt,
      },
    });
    expect(viaTransition("pr_fix_needed", {}, facts("2026-12-05T09:00:00Z")).allowed).toBe(true);
    expect(reasons(viaTransition("pr_fix_needed", {}, facts("2026-12-05T07:00:00Z")))).toEqual([
      {
        code: "guard_failed",
        guard: "pr_fix_needed",
        message: "its pull request's latest fix request came before the ticket entered its state",
      },
    ]);
    expect(reasons(viaTransition("pr_fix_needed", {}, facts(null)))).toEqual([
      {
        code: "guard_failed",
        guard: "pr_fix_needed",
        message: "its pull request asked for no fix",
      },
    ]);
    expect(viaTransition("pr_fix_needed", {}, {}).allowed).toBe(false);
  });

  test("pr_fix_exhausted: can't merge, with max_fix_runs fix requests since the decision", () => {
    const facts = (unmergeable: boolean, fixesSinceDecision: number) => ({
      integration: {
        pr: true,
        mergedAt: null,
        closedAt: null,
        enteredAt: "2026-12-05T08:00:00Z",
        unmergeable,
        fixesSinceDecision,
        maxFixRuns: 2,
      },
    });
    expect(viaTransition("pr_fix_exhausted", {}, facts(true, 2)).allowed).toBe(true);
    expect(reasons(viaTransition("pr_fix_exhausted", {}, facts(true, 1)))).toEqual([
      {
        code: "guard_failed",
        guard: "pr_fix_exhausted",
        message: "fix runs are left (1 of 2 used)",
      },
    ]);
    expect(reasons(viaTransition("pr_fix_exhausted", {}, facts(false, 2)))).toEqual([
      {
        code: "guard_failed",
        guard: "pr_fix_exhausted",
        message: "its pull request has no failing required checks or conflict at its head",
      },
    ]);
    expect(viaTransition("pr_fix_exhausted", {}, {}).allowed).toBe(false);
  });

  test("every guard has a test above", () => {
    // Keeps this file in step with the list of guards in the model.
    expect([...GUARDS].sort() as string[]).toEqual(
      [
        "agent_allowed",
        "auto_done_allowed",
        "capacity",
        "deps_done",
        "has_submission",
        "integrated",
        "low_risk",
        "not_before_passed",
        "not_low_risk",
        "not_auto_done_allowed",
        "pr_closed",
        "pr_fix_exhausted",
        "pr_fix_needed",
        "pr_merged",
        "review_exhausted",
        "review_failed",
        "review_passed",
      ].sort(),
    );
  });
});

describe("canTransition: the default workflow after a review", () => {
  const t = ticket({ status: "agent_review" });
  const after = (
    verdict: "pass" | "reject",
    risk: "low" | "med" | "high",
    round: number,
    humanReview: TransitionContext["humanReview"] = "risk",
  ) => {
    const ctx = context({ review: { verdict, risk, round }, humanReview });
    return allowedTransitions(t, system, ctx)
      .filter((c) => c.allowed)
      .map((c) => c.to);
  };

  test("a low-risk pass goes to done; a higher-risk pass to human review", () => {
    expect(after("pass", "low", 1)).toEqual(["merging"]);
    expect(after("pass", "med", 1)).toEqual(["human_review"]);
    expect(after("pass", "high", 1)).toEqual(["human_review"]);
  });

  test("with human = always, every pass goes to human review", () => {
    expect(after("pass", "low", 1, "always")).toEqual(["human_review"]);
    expect(after("pass", "high", 1, "always")).toEqual(["human_review"]);
  });

  test("with human = never, every pass closes the ticket (§8.4)", () => {
    expect(after("pass", "low", 1, "never")).toEqual(["merging"]);
    expect(after("pass", "med", 1, "never")).toEqual(["merging"]);
    expect(after("pass", "high", 1, "never")).toEqual(["merging"]);
  });

  test("a ticket's own higher risk keeps a low-risk pass from closing it under risk", () => {
    const ctx = context({ review: { verdict: "pass", risk: "low", round: 1 } });
    const high = ticket({ status: "agent_review", risk: "high" });
    expect(systemTransition(high, ctx)?.to).toBe("human_review");
  });

  test("a reject with rounds left under any policy goes back to in_progress", () => {
    for (const policy of ["risk", "always", "never"] as const) {
      expect(after("reject", "low", 2, policy)).toEqual(["in_progress"]);
      expect(after("reject", "high", 3, policy)).toEqual(["human_review"]);
    }
  });

  test("a reject goes back to in_progress until the rounds run out", () => {
    expect(after("reject", "low", 1)).toEqual(["in_progress"]);
    expect(after("reject", "low", 3)).toEqual(["human_review"]);
  });
});

describe("allowedTransitions", () => {
  test("lists every other state in workflow order, with reasons", () => {
    const checks = allowedTransitions(ticket({ depends_on: ["DASH-2"] }), human, context());
    expect(checks.map((c) => c.to)).toEqual([
      "triage",
      "todo",
      "in_progress",
      "agent_review",
      "human_review",
      "merging",
      "done",
      "cancelled",
    ]);
    expect(checks.filter((c) => c.allowed).map((c) => c.to)).toEqual(["cancelled"]);
    expect(checks.find((c) => c.to === "in_progress")).toEqual({
      to: "in_progress",
      allowed: false,
      reasons: [{ code: "guard_failed", guard: "deps_done", message: "waiting for DASH-2" }],
    });
    expect(checks.find((c) => c.to === "todo")).toEqual({
      to: "todo",
      allowed: false,
      reasons: [{ code: "no_transition", message: "no transition from refined to todo" }],
    });
  });

  test("for an agent, only its own ticket's agent transitions", () => {
    const t = ticket({ status: "in_progress" });
    const ctx = context({ submission: { commits: 1 } });
    const own = allowedTransitions(t, agentOf("DASH-42"), ctx).filter((c) => c.allowed);
    expect(own.map((c) => c.to)).toEqual(["agent_review"]);
    const other = allowedTransitions(t, agentOf("DASH-1"), ctx);
    expect(other.every((c) => !c.allowed)).toBe(true);
  });
});

describe("properties", () => {
  const states = DEFAULT_WORKFLOW.states.map((s) => s.id);
  const keys = ["DASH-1", "DASH-2", "DASH-3", "DASH-42"];
  const arbTicket = fc.record({
    key: fc.constantFrom(...keys),
    status: fc.constantFrom(...states),
    depends_on: fc.uniqueArray(fc.constantFrom(...keys.slice(0, 3)), { maxLength: 3 }),
    not_before: fc.option(fc.constantFrom("2026-12-01", "2026-12-05", "2026-12-24"), {
      nil: undefined,
    }),
    risk: fc.option(fc.constantFrom("low", "med", "high") as fc.Arbitrary<"low" | "med" | "high">),
    agent: fc.option(fc.constantFrom("auto", "never") as fc.Arbitrary<"auto" | "never">, {
      nil: undefined,
    }),
  });
  const arbRequester: fc.Arbitrary<Requester> = fc.oneof(
    fc.constantFrom(...ACTORS.filter((a) => a !== "agent")).map((type) => ({ type }) as Requester),
    fc.constantFrom(...keys).map((ticket) => ({ type: "agent", ticket }) as Requester),
  );
  const arbContext: fc.Arbitrary<TransitionContext> = fc.record({
    workflow: fc.constant(DEFAULT_WORKFLOW),
    now: fc.constant(NOW),
    statusOf: fc
      .dictionary(fc.constantFrom(...keys), fc.constantFrom(...states))
      .map((map) => (key: string) => map[key]),
    capacity: fc.constantFrom(true as const, "full"),
    submission: fc.option(fc.record({ commits: fc.nat(3) })),
    review: fc.option(
      fc.record({
        verdict: fc.constantFrom("pass", "reject") as fc.Arbitrary<"pass" | "reject">,
        risk: fc.constantFrom("low", "med", "high") as fc.Arbitrary<"low" | "med" | "high">,
        round: fc.integer({ min: 1, max: 4 }),
      }),
    ),
    maxRounds: fc.integer({ min: 1, max: 4 }),
    humanReview: fc.constantFrom(...HUMAN_REVIEW_POLICIES),
  });

  test("an allowed move uses a matching transition whose guards all hold", () => {
    fc.assert(
      fc.property(arbTicket, arbRequester, arbContext, (t, r, ctx) => {
        for (const check of allowedTransitions(t, r, ctx)) {
          if (!check.allowed) {
            expect(check.reasons.length).toBeGreaterThan(0);
            continue;
          }
          const tr = check.transition;
          expect(tr.from === t.status || tr.from === "*").toBe(true);
          expect(tr.to).toBe(check.to);
          expect(tr.actor).toContain(r.type);
          if (r.type === "agent") expect(r.ticket).toBe(t.key);
          for (const g of tr.guards ?? []) expect(checkGuard(g, t, ctx)).toBe(true);
        }
      }),
    );
  });

  test("low_risk and not_low_risk, review_failed and review_exhausted never both hold", () => {
    fc.assert(
      fc.property(arbTicket, arbContext, (t, ctx) => {
        const holds = (g: Guard) => checkGuard(g, t, ctx) === true;
        expect(holds("low_risk")).toBe(!holds("not_low_risk"));
        expect(holds("auto_done_allowed")).toBe(!holds("not_auto_done_allowed"));
        expect(holds("review_failed") && holds("review_exhausted")).toBe(false);
      }),
    );
  });

  test("after any review, a ticket in agent_review has exactly one system move (§8.2)", () => {
    fc.assert(
      fc.property(arbTicket, arbContext, (t, ctx) => {
        if (!ctx.review) return;
        const inReview = { ...t, status: "agent_review" };
        const allowed = allowedTransitions(inReview, system, ctx).filter((c) => c.allowed);
        expect(allowed).toHaveLength(1);
        expect(systemTransition(inReview, ctx)?.to).toBe(allowed[0]?.to);
      }),
    );
  });

  test("allowedTransitions agrees with canTransition", () => {
    fc.assert(
      fc.property(arbTicket, arbRequester, arbContext, (t, r, ctx) => {
        for (const { to, ...check } of allowedTransitions(t, r, ctx)) {
          expect(check).toEqual(canTransition(t, to, r, ctx));
        }
      }),
    );
  });
});

describe("systemTransition", () => {
  test("is the first system transition whose guards hold, in file order", () => {
    const workflow: Workflow = {
      states: [
        { id: "review", name: "Review", category: "review" },
        { id: "a", name: "A", category: "done" },
        { id: "b", name: "B", category: "done" },
      ],
      transitions: [
        { from: "review", to: "a", actor: ["human"] },
        { from: "review", to: "a", actor: ["system"], guards: ["review_failed"] },
        { from: "*", to: "b", actor: ["system"], guards: ["review_passed"] },
        { from: "review", to: "a", actor: ["system"], guards: ["review_passed"] },
      ],
    };
    const t = ticket({ status: "review" });
    const pass = context({ workflow, review: { verdict: "pass", risk: "high", round: 1 } });
    expect(systemTransition(t, pass)).toMatchObject({ from: "*", to: "b" });
    const reject = context({ workflow, review: { verdict: "reject", risk: "low", round: 1 } });
    expect(systemTransition(t, reject)).toMatchObject({ from: "review", to: "a" });
  });

  test("is undefined when no system transition's guards hold", () => {
    expect(systemTransition(ticket({ status: "agent_review" }), context())).toBeUndefined();
    expect(systemTransition(ticket({ status: "todo" }), context())).toBeUndefined();
  });
});
