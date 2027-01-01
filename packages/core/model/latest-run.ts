/**
 * Which of a ticket's runs is its latest (§7.8): the last one started, and
 * on a tie in `started_at` the greater id. A run dropped during its start
 * (§7.6) never had an agent at work, so it doesn't hide the run before it:
 * what that one waits for, or offers the person, still stands. One rule for
 * the inbox, the Runs tab, `board run <KEY>` and the engine's run actions, so
 * they all pick the same run whatever the order they list the runs in. No zod
 * here: the mods bundle it.
 */
import type { Run } from "./run.ts";

type Started = Pick<Run, "id" | "started_at"> & Partial<Pick<Run, "dropped">>;

/**
 * Whether `run` started after `than`; on a tie in `started_at`, whether its
 * id is greater. A dropped run comes before every other.
 */
export function isLaterRun(run: Started, than: Started): boolean {
  const dropped = run.dropped === true;
  if (dropped !== (than.dropped === true)) return !dropped;
  const a = Date.parse(run.started_at);
  const b = Date.parse(than.started_at);
  return a > b || (a === b && run.id > than.id);
}

/** The latest of `runs` ({@link isLaterRun}), or `undefined` when there are none. */
export function latestRun<R extends Started>(runs: Iterable<R>): R | undefined {
  let latest: R | undefined;
  for (const run of runs) if (latest === undefined || isLaterRun(run, latest)) latest = run;
  return latest;
}

/**
 * The latest of `runs` that is an implementation run (§7.8: runs of other
 * kinds don't count), which the Runs tab, `board run <KEY>` and the engine's
 * restart and take over act on. `runs` are one ticket's.
 */
export function latestImplementationRun<R extends Started & Pick<Run, "kind">>(
  runs: Iterable<R>,
): R | undefined {
  let latest: R | undefined;
  for (const run of runs) {
    if (run.kind === "implement" && (latest === undefined || isLaterRun(run, latest))) {
      latest = run;
    }
  }
  return latest;
}
