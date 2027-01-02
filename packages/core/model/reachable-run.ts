/**
 * Whether a run's agent can still be reached (§7.8, §7.10). One rule for the
 * tracker, every view's **Go to agent** and `board attach`, so what is
 * offered and what acts on it agree. No zod here: the mods bundle it.
 */
import type { InboxKind } from "./inbox.ts";
import type { Run, RunState } from "./run.ts";

/** The states of a run under way. */
const UNDER_WAY: readonly RunState[] = ["starting", "working", "blocked"];

/**
 * Whether a run is stopped only because its agent rested too long, in a
 * terminal that still runs (`rested`, §7.8): the person can answer there, and
 * the run may go on.
 */
export function isRunResting(run: Pick<Run, "state" | "rested">): boolean {
  return run.state === "stopped" && run.rested === true;
}

/**
 * Whether **Go to agent** can reach a run's agent through the engine (§7.10):
 * it has a terminal, and is under way or rests there after only the stop
 * grace ended the run (`rested`, §7.8). Every view and `board attach` ask
 * this; the mods' `goToAgent` keeps the same rule, as not every mod has this
 * bundle (`mods/shared/board-agent.test.ts` holds the two together).
 */
export function agentReachable(run: Pick<Run, "state" | "terminal" | "rested">): boolean {
  if (run.terminal === null) return false;
  return UNDER_WAY.includes(run.state) || isRunResting(run);
}

/**
 * Whether an inbox item offers **Go to agent** (§3.1 Level 1): it names its
 * run, and is about an agent that asks (`agent_blocked`) or that rests and
 * may have asked (`agent_stopped` with `rested`), so {@link agentReachable}.
 */
export function offersAgent(item: {
  kind: InboxKind;
  run?: string | null | undefined;
  rested?: boolean | undefined;
}): boolean {
  if (typeof item.run !== "string") return false;
  return item.kind === "agent_blocked" || (item.kind === "agent_stopped" && item.rested === true);
}
