/**
 * Tracking runs (§7.8) as pure rules: what an observation of a run's
 * terminal (a status, a turn, its end, its absence, the stop grace running
 * out) means for the run. The engine follows the events, keeps the timers
 * and writes the runs.
 *
 * | Observation | Run |
 * |---|---|
 * | status `working` | `working`; the stop grace is cancelled |
 * | status `blocked` | `blocked`; the stop grace is cancelled |
 * | status `idle` / `done` after a submission | `submitted` |
 * | status `idle` / `done` without one, after `blocked` | `working`; the stop grace starts |
 * | a turn (the status left `working`) to `idle` / `done` | `submitted` after a submission, else the stop grace starts |
 * | the stop grace ran out | `submitted` after a submission, else `stopped` |
 * | the terminal ended | `submitted` after a submission, else `failed` |
 * | no terminal (reconciliation) | `submitted` after a submission, else `failed` |
 *
 * A chat run (§9.3) rests between messages: resting leaves it `working`
 * (`blocked` becomes `working` again), no stop grace applies and nothing
 * makes it `submitted`; it is `failed` when its terminal ends by itself.
 *
 * A finished run never changes, but for one: a run that only the stop grace
 * ended goes on when its agent works again, which the engine decides, since
 * it depends on the run's ticket and later runs.
 */
import { durationMs } from "../model/common.ts";
import { CONFIG_DEFAULTS, type GlobalConfig, type Project } from "../model/config.ts";
import { FINISHED_RUN_STATES, type Run, type RunState } from "../model/run.ts";
import { ANY_STATE, type Workflow } from "../model/workflow.ts";

/** Statuses (OSC 7501) that mean the agent waits for the person or is through. */
const RESTING = new Set(["idle", "done"]);

/** What the engine saw of a run's terminal. */
export type RunObservation =
  /** A status report; `null` when the program cleared it. */
  | { type: "status"; state: string | null }
  /** The status left `working` (`turn` event); `state` is the new status. */
  | { type: "turn"; state: string }
  /** The terminal's program ended. */
  | {
      type: "finished";
      exitCode: number | null;
      signal: number | null;
      reason: string | null;
    }
  /** Reconciliation found no terminal for the run on its node. */
  | { type: "gone" }
  /** The stop grace ran out while the agent rested. */
  | { type: "grace" }
  /** The run submitted (`board submit`); `resting` when its agent's last status was idle or done. */
  | { type: "submission"; resting: boolean }
  /**
   * Reconciliation found the terminal live with this status: like a status,
   * but a resting agent without a submission starts the stop grace, as its
   * turn may have been missed.
   */
  | { type: "found"; state: string | null };

/** What to do with a run after an observation. */
export interface RunTracking {
  /** The run's new state and why it failed; left out when it stays. */
  next?: { state: RunState; error?: string };
  /** Start or cancel the stop-grace timer, or leave it as it is. */
  grace: "start" | "cancel" | "keep";
}

const KEEP: RunTracking = { grace: "keep" };

/** Whether a status word means the agent is resting: `idle` or `done`. */
export function isResting(state: string | null | undefined): boolean {
  return state != null && RESTING.has(state);
}

/** The rules of §7.8; see the table at the top of this module. */
export function trackRun(
  run: Pick<Run, "state" | "submitted_at"> & Partial<Pick<Run, "kind">>,
  observation: RunObservation,
): RunTracking {
  if (FINISHED_RUN_STATES.includes(run.state)) return KEEP;
  if (run.kind === "chat") return trackChat(run, observation);
  const submitted = run.submitted_at !== undefined;
  const to = (state: RunState, grace: RunTracking["grace"] = "cancel"): RunTracking =>
    run.state === state ? { grace } : { next: { state }, grace };
  switch (observation.type) {
    case "status":
    case "found": {
      const state = observation.state;
      if (state === "working") return to("working");
      if (state === "blocked") return to("blocked");
      if (!isResting(state)) return KEEP;
      if (submitted) return to("submitted");
      if (observation.type === "found" || run.state === "blocked") return to("working", "start");
      return KEEP;
    }
    case "turn":
      if (!isResting(observation.state)) return KEEP;
      return submitted ? to("submitted") : { grace: "start" };
    case "grace":
      return to(submitted ? "submitted" : "stopped");
    case "submission":
      return observation.resting ? to("submitted") : KEEP;
    case "finished":
      return submitted
        ? to("submitted")
        : { next: { state: "failed", error: endedError(observation) }, grace: "cancel" };
    case "gone":
      return submitted
        ? to("submitted")
        : {
            next: { state: "failed", error: "its terminal is gone (reconciliation)" },
            grace: "cancel",
          };
  }
}

/** A chat run (§9.3): only its terminal's end finishes it, and it knows no stop grace. */
function trackChat(run: Pick<Run, "state">, observation: RunObservation): RunTracking {
  const to = (state: RunState): RunTracking =>
    run.state === state ? KEEP : { next: { state }, grace: "keep" };
  switch (observation.type) {
    case "status":
    case "found":
      if (observation.state === "blocked") return to("blocked");
      return observation.state === "working" || isResting(observation.state) ? to("working") : KEEP;
    case "turn":
      return isResting(observation.state) ? to("working") : KEEP;
    case "finished":
      return {
        next: { state: "failed", error: endedError(observation, "the chat's terminal ended") },
        grace: "keep",
      };
    case "gone":
      return {
        next: { state: "failed", error: "its terminal is gone (reconciliation)" },
        grace: "keep",
      };
    case "grace":
    case "submission":
      return KEEP;
  }
}

/** Why a run whose terminal ended without a submission failed. */
function endedError(
  how: { exitCode: number | null; signal: number | null; reason: string | null },
  what = "the agent's terminal ended without a submission",
) {
  const parts: string[] = [];
  if (how.exitCode !== null) parts.push(`exit code ${how.exitCode}`);
  if (how.signal !== null) parts.push(`signal ${how.signal}`);
  if (how.reason !== null && how.reason !== "exited") parts.push(how.reason);
  const why = parts.length > 0 ? ` (${parts.join(", ")})` : "";
  return `${what}${why}`;
}

/** `stop_grace` of a project (§12.2), else the global one (§12.1), else 2 minutes; in ms. */
export function stopGraceMs(
  project: Pick<Project, "stop_grace"> | undefined,
  global: Pick<GlobalConfig, "stop_grace"> | undefined,
): number {
  return durationMs(project?.stop_grace ?? global?.stop_grace ?? CONFIG_DEFAULTS.stop_grace);
}

/**
 * Where taking over a ticket moves it (§7.8): back to the state an agent
 * picks it up from. That is the source of the first transition into its
 * state the `agent` actor may take (`refined` in the default workflow), else
 * the first `todo` state; `undefined` when the workflow has no `todo` state.
 */
export function takeOverTarget(
  workflow: Pick<Workflow, "states" | "transitions">,
  status: string,
): string | undefined {
  const ids = new Set(workflow.states.map((s) => s.id));
  const pickup = workflow.transitions.find(
    (t) =>
      t.to === status &&
      t.from !== ANY_STATE &&
      t.from !== status &&
      ids.has(t.from) &&
      t.actor.includes("agent"),
  );
  return pickup?.from ?? workflow.states.find((s) => s.category === "todo")?.id;
}
