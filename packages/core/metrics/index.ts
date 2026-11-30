/**
 * Pulse rows (§3.1 Level 0): per project, progress over leaf tickets, `⚑`,
 * `●`, `⛔`, the next scheduled run and the most urgent state. Pure functions
 * over a project's tickets, runs, inbox items and schedules.
 */
import { FINISHED_RUN_STATES, type RunState } from "../model/run.ts";
import { DEFAULT_SCHEDULE_ENABLED } from "../model/schedule.ts";
import type { StateCategory, Workflow } from "../model/workflow.ts";

/** The ticket fields the pulse needs; a full `Ticket` fits. */
export interface MetricsTicket {
  key: string;
  status: string;
  parent?: string | null | undefined;
  depends_on?: readonly string[] | undefined;
}

/** The run fields the pulse needs; a full `Run` fits. */
export interface MetricsRun {
  project: string;
  ticket: string | null;
  state: RunState;
}

/** The inbox item fields the pulse needs; a full `InboxItem` fits. */
export interface MetricsInboxItem {
  project: string;
}

/** The schedule fields the pulse needs; a full `Schedule` fits. */
export interface MetricsSchedule {
  id: string;
  enabled?: boolean | undefined;
}

/**
 * The next time a schedule runs after `now`, or `null` if it never does.
 * Cron parsing belongs to the scheduler (engine); the pulse only picks the
 * earliest of the answers.
 */
export type NextRunOf<S extends MetricsSchedule> = (schedule: S, now: Date) => Date | null;

/** A ticket's state category in the workflow, or `undefined` for a state it doesn't have. */
export function categoryOf(
  workflow: Pick<Workflow, "states">,
  status: string,
): StateCategory | undefined {
  return workflow.states.find((state) => state.id === status)?.category;
}

/** Leaf tickets: tickets that no other ticket names as its `parent` (§2). */
export function leafTickets<T extends MetricsTicket>(tickets: Iterable<T>): T[] {
  const list = [...tickets];
  const parents = new Set(list.map((t) => t.parent).filter((p): p is string => p != null));
  return list.filter((t) => !parents.has(t.key));
}

export interface Progress {
  /** Leaf tickets in a `done` state. */
  done: number;
  /** Leaf tickets that aren't cancelled. */
  total: number;
  /** `done ÷ total` as a whole percentage, rounded down; `null` when `total` is 0. */
  percent: number | null;
}

/**
 * Progress (§3.1): `done leaf tickets ÷ (all leaf tickets − cancelled)`.
 * A ticket whose state isn't in the workflow counts as not done.
 */
export function progress(
  tickets: Iterable<MetricsTicket>,
  workflow: Pick<Workflow, "states">,
): Progress {
  let done = 0;
  let total = 0;
  for (const t of leafTickets(tickets)) {
    const category = categoryOf(workflow, t.status);
    if (category === "cancelled") continue;
    total++;
    if (category === "done") done++;
  }
  return { done, total, percent: total === 0 ? null : Math.floor((done * 100) / total) };
}

/** Whether a run hasn't finished yet: `starting`, `working` or `blocked`. */
export function isRunInProgress(run: Pick<MetricsRun, "state">): boolean {
  return !FINISHED_RUN_STATES.includes(run.state);
}

/** `●` (§3.1): the project's agent runs in progress, of any kind. */
export function runningCount(project: string, runs: Iterable<MetricsRun>): number {
  let count = 0;
  for (const run of runs) if (run.project === project && isRunInProgress(run)) count++;
  return count;
}

/** `⚑` (§3.1): the project's open inbox items (dismissed items are already left out). */
export function inboxCount(project: string, inbox: Iterable<MetricsInboxItem>): number {
  let count = 0;
  for (const item of inbox) if (item.project === project) count++;
  return count;
}

/**
 * The tickets counted by `⛔` (§3.1): tickets in an `active` state with a
 * dependency that isn't in a `done` state, and tickets with a `blocked` run.
 * A dependency that names no known ticket isn't done, so it blocks, as for
 * `deps_done` (D38). Each ticket counts once.
 */
export function blockedTickets<T extends MetricsTicket>(
  project: string,
  tickets: Iterable<T>,
  workflow: Pick<Workflow, "states">,
  runs: Iterable<MetricsRun>,
): T[] {
  const list = [...tickets];
  const byKey = new Map(list.map((t) => [t.key, t]));
  const blockedRuns = new Set<string>();
  for (const run of runs) {
    if (run.project === project && run.state === "blocked" && run.ticket !== null) {
      blockedRuns.add(run.ticket);
    }
  }
  const isDone = (key: string) => {
    const dep = byKey.get(key);
    return dep !== undefined && categoryOf(workflow, dep.status) === "done";
  };
  return list.filter(
    (t) =>
      blockedRuns.has(t.key) ||
      (categoryOf(workflow, t.status) === "active" && !(t.depends_on ?? []).every(isDone)),
  );
}

export interface NextRun {
  schedule: string;
  /** ISO 8601 date-time, UTC. */
  at: string;
}

/** `⏲` (§3.1, §10): the earliest next run of the project's enabled schedules, or `null`. */
export function nextScheduledRun<S extends MetricsSchedule>(
  schedules: Iterable<S>,
  nextRunOf: NextRunOf<S>,
  now: Date,
): NextRun | null {
  let best: { schedule: string; at: Date } | null = null;
  for (const schedule of schedules) {
    if (!(schedule.enabled ?? DEFAULT_SCHEDULE_ENABLED)) continue;
    const at = nextRunOf(schedule, now);
    if (at === null || Number.isNaN(at.getTime())) continue;
    if (
      best === null ||
      at.getTime() < best.at.getTime() ||
      (at.getTime() === best.at.getTime() && schedule.id < best.schedule)
    ) {
      best = { schedule: schedule.id, at };
    }
  }
  return best && { schedule: best.schedule, at: best.at.toISOString() };
}

/** A project's most urgent state, most urgent first (§3.1). */
export const PULSE_STATES = ["blocked", "needs_you", "working", "idle"] as const;
export type PulseState = (typeof PULSE_STATES)[number];

/** The theme colour of each pulse state (§3.1). */
export const PULSE_STATE_COLOURS: Readonly<Record<PulseState, string>> = {
  blocked: "blocked",
  needs_you: "done",
  working: "working",
  idle: "idle",
};

/** The most urgent state: blocked (`⛔`) > needs you (`⚑`) > working (`●`) > idle. */
export function pulseState(counts: {
  blocked: number;
  inbox: number;
  running: number;
}): PulseState {
  if (counts.blocked > 0) return "blocked";
  if (counts.inbox > 0) return "needs_you";
  if (counts.running > 0) return "working";
  return "idle";
}

/** One project's row in the pulse drawer (§3.1). */
export interface PulseRow {
  project: string;
  progress: Progress;
  /** `⚑` */
  inbox: number;
  /** `●` */
  running: number;
  /** `⛔` */
  blocked: number;
  /** `⏲` */
  next_run: NextRun | null;
  state: PulseState;
}

export interface PulseRowInput<S extends MetricsSchedule> {
  /** The project's slug. */
  project: string;
  /** The project's effective workflow. */
  workflow: Pick<Workflow, "states">;
  /** The project's tickets. */
  tickets: Iterable<MetricsTicket>;
  /** Runs; those of other projects are ignored. */
  runs: Iterable<MetricsRun>;
  /** Open inbox items; those of other projects are ignored. */
  inbox: Iterable<MetricsInboxItem>;
  /** The project's schedules. */
  schedules: Iterable<S>;
  nextRunOf: NextRunOf<S>;
  now: Date;
}

/** Computes a project's pulse row (§3.1 Level 0). */
export function pulseRow<S extends MetricsSchedule>(input: PulseRowInput<S>): PulseRow {
  const tickets = [...input.tickets];
  const runs = [...input.runs];
  const inbox = inboxCount(input.project, input.inbox);
  const running = runningCount(input.project, runs);
  const blocked = blockedTickets(input.project, tickets, input.workflow, runs).length;
  return {
    project: input.project,
    progress: progress(tickets, input.workflow),
    inbox,
    running,
    blocked,
    next_run: nextScheduledRun(input.schedules, input.nextRunOf, input.now),
    state: pulseState({ blocked, inbox, running }),
  };
}
