/** Transition checks: actors and guards (§6.2, §6.3). */
import type { Actor } from "../model/common.ts";
import type { HumanReviewPolicy } from "../model/config.ts";
import type { Review } from "../model/review.ts";
import type { Ticket } from "../model/ticket.ts";
import { ANY_STATE, type Guard, type Transition, type Workflow } from "../model/workflow.ts";

/**
 * Who asks for a transition (§6.2). An agent acts with a run-scoped token and
 * may move only the ticket its run belongs to.
 */
export type Requester =
  | { type: "human" }
  | { type: "system" }
  | { type: "agent" /** The ticket the agent's run belongs to. */; ticket: string };

/** The ticket fields the checks read. */
export type TransitionTicket = Pick<Ticket, "key" | "status"> &
  Partial<Pick<Ticket, "depends_on" | "not_before" | "risk" | "agent">>;

/**
 * Facts about the world the guards need. The core has no I/O, so the engine
 * gathers them: the effective workflow, other tickets' states, run capacity,
 * the current run's submission and the latest review.
 */
export interface TransitionContext {
  /** The project's effective workflow (§6.4). */
  workflow: Pick<Workflow, "states" | "transitions">;
  /** The current time, for `not_before_passed`. */
  now: Date;
  /**
   * The time zone a date-only `not_before` is read in (an IANA name); the
   * host's when left out, as for schedules (§10, decision D39). A date-only
   * `not_before` has passed from midnight of that day.
   */
  timezone?: string | undefined;
  /** The state of another ticket of the project, or `undefined` if there is none. */
  statusOf: (key: string) => string | undefined;
  /**
   * Whether the project and node limits allow another run (§7.4); `capacity`.
   * A string is a limit that is reached, as the reason.
   */
  capacity: true | string;
  /**
   * The current run's submission: commits on its branch beyond the base;
   * `has_submission`. Left out when the run hasn't submitted.
   */
  submission?: { commits: number } | null | undefined;
  /** The latest review round of the ticket, if any. */
  review?: Pick<Review, "verdict" | "risk" | "round"> | null | undefined;
  /** `[review] max_rounds`, with defaults applied (§8.3). */
  maxRounds: number;
  /** `[review] human`, with defaults applied (§8.4). */
  humanReview: HumanReviewPolicy;
  /**
   * The ticket's integration (§8.5) for `integrated`, `pr_merged`,
   * `pr_closed`, `pr_fix_needed` and `pr_fix_exhausted`. Left out, the ticket follows no pull request: its
   * integration is done before it enters a state with `integrate`, so
   * `integrated` holds and the others don't.
   */
  integration?: IntegrationFacts | undefined;
}

/** What the engine knows of a ticket's integration (§6.3, §8.5). */
export interface IntegrationFacts {
  /**
   * Whether the ticket follows a pull request: the project's effective
   * `[integrate] mode` is `pr` and its branch has something to integrate.
   */
  pr: boolean;
  /** When its pull request was merged, as the engine saw it; `null` while it isn't. */
  mergedAt: string | null;
  /** When its pull request was closed without merging; `null` while it isn't. */
  closedAt: string | null;
  /** When the ticket entered its current state (§11); `null` when unknown. */
  enteredAt: string | null;
  /** When the ticket's latest fix request (§8.5) was made; `null` without one. */
  fixAt?: string | null;
  /**
   * Whether its pull request has failing required checks or a conflict at
   * its head, as the engine last saw it (§8.5).
   */
  unmergeable?: boolean;
  /** Its fix requests since the person's latest decision (since the start without one). */
  fixesSinceDecision?: number;
  /** `[integrate] max_fix_runs`, with defaults applied (§8.5). */
  maxFixRuns?: number;
}

export type TransitionProblemCode =
  /** The ticket's state, or the target, isn't a state of the workflow. */
  | "unknown_state"
  /**
   * The ticket is already in the target state. Validation rejects transitions
   * from a state to itself, and `from = "*"` never matches it (decision D39).
   */
  | "same_state"
  /** No transition leads from the ticket's state to the target. */
  | "no_transition"
  /** A transition exists, but not for this actor. */
  | "actor_not_allowed"
  /** An agent asked to move a ticket that isn't its run's. */
  | "not_own_ticket"
  /** A guard doesn't hold. */
  | "guard_failed";

export interface TransitionProblem {
  code: TransitionProblemCode;
  /** The guard that failed, for `guard_failed`. */
  guard?: Guard;
  message: string;
}

export type TransitionCheck =
  | { allowed: true; transition: Transition }
  | { allowed: false; reasons: TransitionProblem[] };

/**
 * Whether `requester` may move `ticket` to the state `to` now (§6.2). Allowed if
 * some transition from the ticket's state (or from `*`, which means any state
 * but `to`) to `to` lists the
 * requester's actor type and all its guards hold; that transition is returned.
 * Otherwise returns why not, without duplicates: for each candidate transition,
 * the actor problem or the guards that fail.
 */
export function canTransition(
  ticket: TransitionTicket,
  to: string,
  requester: Requester,
  context: TransitionContext,
): TransitionCheck {
  const { workflow } = context;
  const ids = new Set(workflow.states.map((s) => s.id));
  const reasons = new Reasons();

  if (!ids.has(ticket.status)) {
    reasons.add({ code: "unknown_state", message: `state ${ticket.status} doesn't exist` });
  }
  if (!ids.has(to)) reasons.add({ code: "unknown_state", message: `state ${to} doesn't exist` });
  if (to === ticket.status) {
    reasons.add({ code: "same_state", message: `${ticket.key} is already in ${to}` });
  }
  if (requester.type === "agent" && requester.ticket !== ticket.key) {
    reasons.add({
      code: "not_own_ticket",
      message: `an agent can only move its own ticket (${requester.ticket})`,
    });
  }
  if (reasons.size > 0) return { allowed: false, reasons: reasons.list() };

  const candidates = workflow.transitions.filter(
    (t) =>
      t.to === to && (t.from === ticket.status || (t.from === ANY_STATE && to !== ticket.status)),
  );
  if (candidates.length === 0) {
    return {
      allowed: false,
      reasons: [{ code: "no_transition", message: `no transition from ${ticket.status} to ${to}` }],
    };
  }

  for (const transition of candidates) {
    if (!transition.actor.includes(requester.type)) {
      reasons.add({
        code: "actor_not_allowed",
        message: `${ticket.status} → ${to} is for ${list(transition.actor)}, not ${requester.type}`,
      });
      continue;
    }
    const failed = (transition.guards ?? []).flatMap((guard) => {
      const why = checkGuard(guard, ticket, context);
      return why === true ? [] : [{ code: "guard_failed" as const, guard, message: why }];
    });
    if (failed.length === 0) return { allowed: true, transition };
    for (const problem of failed) reasons.add(problem);
  }
  return { allowed: false, reasons: reasons.list() };
}

export type TargetCheck = { to: string } & TransitionCheck;

/**
 * For every other state of the workflow, in workflow order, whether `requester`
 * may move `ticket` there now, and why not (§13.3 `GET /v1/tickets/:key/transitions`,
 * used while dragging a card).
 */
export function allowedTransitions(
  ticket: TransitionTicket,
  requester: Requester,
  context: TransitionContext,
): TargetCheck[] {
  return context.workflow.states
    .filter((state) => state.id !== ticket.status)
    .map((state) => ({ to: state.id, ...canTransition(ticket, state.id, requester, context) }));
}

/**
 * The `system` transition the engine takes for `ticket` now (§6.2, §8.2):
 * the first transition of the workflow, in file order, from the ticket's
 * state (or `*`) that lists the `system` actor and whose guards all hold.
 * Undefined when there is none, and the ticket stays where it is.
 */
export function systemTransition(
  ticket: TransitionTicket,
  context: TransitionContext,
): Transition | undefined {
  const ids = new Set(context.workflow.states.map((s) => s.id));
  if (!ids.has(ticket.status)) return undefined;
  return context.workflow.transitions.find(
    (t) =>
      t.actor.includes("system") &&
      (t.from === ticket.status || t.from === ANY_STATE) &&
      t.to !== ticket.status &&
      ids.has(t.to) &&
      (t.guards ?? []).every((guard) => checkGuard(guard, ticket, context) === true),
  );
}

/** `true` if `guard` holds for `ticket` (§6.3), otherwise why not. */
export function checkGuard(
  guard: Guard,
  ticket: TransitionTicket,
  context: TransitionContext,
): true | string {
  switch (guard) {
    case "deps_done": {
      const done = new Set(
        context.workflow.states.filter((s) => s.category === "done").map((s) => s.id),
      );
      const open = (ticket.depends_on ?? []).filter((key) => {
        const status = context.statusOf(key);
        return status === undefined || !done.has(status);
      });
      return open.length === 0 || `waiting for ${open.join(", ")}`;
    }
    case "not_before_passed":
      return (
        notBeforePassed(ticket.not_before, context.now, context.timezone) ||
        `not before ${ticket.not_before}`
      );
    case "capacity":
      return context.capacity === true || context.capacity;
    case "has_submission": {
      if (!context.submission) return "the run hasn't submitted";
      return (
        context.submission.commits > 0 || "the submitted branch has no commits beyond the base"
      );
    }
    case "review_passed":
      return context.review?.verdict === "pass" || noPass(context);
    case "review_failed":
      if (context.review?.verdict !== "reject") return noReject(context);
      return roundsLeft(context) || `no review rounds left (${context.maxRounds})`;
    case "review_exhausted":
      if (context.review?.verdict !== "reject") return noReject(context);
      return !roundsLeft(context) || "review rounds are left";
    case "low_risk":
      return lowRisk(ticket, context) || notLowRiskReason(ticket, context);
    case "not_low_risk":
      return !lowRisk(ticket, context) || "the review and the ticket are low risk";
    case "auto_done_allowed":
      return autoDoneAllowed(ticket, context) || humanReviewReason(ticket, context);
    case "not_auto_done_allowed":
      return (
        !autoDoneAllowed(ticket, context) || "the project's review policy closes the ticket itself"
      );
    case "agent_allowed":
      return ticket.agent !== "never" || "the ticket is set to agent: never";
    case "integrated": {
      const facts = context.integration;
      if (!facts?.pr) return true;
      return facts.mergedAt !== null || "its pull request isn't merged yet";
    }
    case "pr_merged": {
      const facts = context.integration;
      if (!facts?.pr) return "the ticket follows no pull request";
      const category = context.workflow.states.find((s) => s.id === ticket.status)?.category;
      if (category === "cancelled") return "a cancelled ticket stays cancelled";
      if (facts.mergedAt === null) return "its pull request isn't merged";
      return (
        since(facts.mergedAt, facts.enteredAt) ||
        "its pull request was merged before the ticket entered its state"
      );
    }
    case "pr_closed": {
      const facts = context.integration;
      if (!facts?.pr) return "the ticket follows no pull request";
      if (facts.mergedAt !== null || facts.closedAt === null) {
        return "its pull request isn't closed without merging";
      }
      return (
        since(facts.closedAt, facts.enteredAt) ||
        "its pull request was closed before the ticket entered its state"
      );
    }
    case "pr_fix_needed": {
      const facts = context.integration;
      if (!facts?.pr) return "the ticket follows no pull request";
      if (facts.fixAt == null) return "its pull request asked for no fix";
      return (
        since(facts.fixAt, facts.enteredAt) ||
        "its pull request's latest fix request came before the ticket entered its state"
      );
    }
    case "pr_fix_exhausted": {
      const facts = context.integration;
      if (!facts?.pr) return "the ticket follows no pull request";
      if (!facts.unmergeable) {
        return "its pull request has no failing required checks or conflict at its head";
      }
      const max = facts.maxFixRuns ?? 0;
      return (
        (facts.fixesSinceDecision ?? 0) >= max ||
        `fix runs are left (${facts.fixesSinceDecision ?? 0} of ${max} used)`
      );
    }
  }
}

/**
 * Whether `at` isn't before `entered` (an unknown entry counts as before it).
 * `at` is the forge's clock (`merged_at`, `closed_at`) and `entered` the
 * engine's, compared as they are: with the two clocks apart, a move made
 * within that gap of the merge or close can be classed the wrong way (a
 * merge then counts as one the ticket can't follow, §8.5). Accepted: the
 * gap is seconds, a person's moves rarely fall in it.
 */
function since(at: string, entered: string | null): boolean {
  return entered === null || !(Date.parse(at) < Date.parse(entered));
}

function noPass(context: TransitionContext): string {
  return context.review ? "the latest review didn't pass" : "the ticket has no review";
}

function noReject(context: TransitionContext): string {
  return context.review ? "the latest review wasn't a reject" : "the ticket has no review";
}

function roundsLeft(context: TransitionContext): boolean {
  return (context.review?.round ?? 0) < context.maxRounds;
}

function lowRisk(ticket: TransitionTicket, context: TransitionContext): boolean {
  return context.review?.risk === "low" && (ticket.risk == null || ticket.risk === "low");
}

/**
 * Whether the project's review policy closes the ticket without a human
 * (§8.4): `never` always, `risk` when the review and the ticket are low
 * risk, `always` never.
 */
function autoDoneAllowed(ticket: TransitionTicket, context: TransitionContext): boolean {
  switch (context.humanReview) {
    case "never":
      return true;
    case "always":
      return false;
    case "risk":
      return lowRisk(ticket, context);
  }
}

function humanReviewReason(ticket: TransitionTicket, context: TransitionContext): string {
  if (context.humanReview === "always") {
    return "the project's review policy always asks for a human review";
  }
  return `the project's review policy asks for a human review: ${notLowRiskReason(ticket, context)}`;
}

function notLowRiskReason(ticket: TransitionTicket, context: TransitionContext): string {
  if (!context.review) return "the ticket has no review";
  if (context.review.risk !== "low") return `the review's risk is ${context.review.risk}`;
  return `the ticket's risk is ${ticket.risk}`;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Whether `notBefore` is empty or in the past. A date-only value has passed
 * from the start of that day in `timezone`, by default the host's (decision D39).
 */
export function notBeforePassed(
  notBefore: string | null | undefined,
  now: Date,
  timezone?: string,
): boolean {
  if (notBefore == null) return true;
  if (DATE_ONLY.test(notBefore)) return calendarDate(now, timezone) >= notBefore;
  return Date.parse(notBefore) <= now.getTime();
}

/** `YYYY-MM-DD` of `date` in `timezone`, or in the host's time zone. */
function calendarDate(date: Date, timezone: string | undefined): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function list(actors: readonly Actor[]): string {
  return actors.join(" or ");
}

/** Problems in order, without duplicates. */
class Reasons {
  private readonly byKey = new Map<string, TransitionProblem>();
  get size() {
    return this.byKey.size;
  }
  add(problem: TransitionProblem) {
    const key = `${problem.code}\u0000${problem.guard ?? ""}\u0000${problem.message}`;
    if (!this.byKey.has(key)) this.byKey.set(key, problem);
  }
  list(): TransitionProblem[] {
    return [...this.byKey.values()];
  }
}
