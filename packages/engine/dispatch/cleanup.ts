/**
 * The `cleanup` effect (§6.3): as soon as a ticket enters a state that has
 * it (`done` and `cancelled` in the default workflow), the engine removes
 * the terminals of its finished runs (`[cleanup] terminals = "at_close"`,
 * the default); once the ticket has stayed there `keep_worktrees` (§12.2,
 * 7 days by default), it removes the worktrees of its runs, and their
 * terminals if they are still there (§7.8), on their nodes. Branches stay.
 * Each run is cleaned once (`terminal_cleaned_at`, `cleaned_at`); a run of a
 * ticket reopened and closed again is cleaned on its own.
 */
import {
  type CleanupTerminals,
  CONFIG_DEFAULTS,
  durationMs,
  isRunInProgress,
  type Project,
  type Run,
} from "@herdr-board/core";
import { type NodesResponse, RUN_LABEL } from "../nodes/service.ts";
import { type NodeRuntime, RuntimeError } from "../runtime/types.ts";
import { removeRunFiles } from "../sandbox/run-files.ts";
import type { Store } from "../store/store.ts";
import { type Exec, nodeCommands } from "./checkout.ts";
import { checkBranchHead, knownBranch } from "./clone-checks.ts";
import { guardedScript } from "./git.ts";
import { hasEffect } from "./integrate.ts";

/** The project's `keep_worktrees` in milliseconds. */
export function keepWorktreesMs(project: Pick<Project, "keep_worktrees">): number {
  return durationMs(project.keep_worktrees ?? CONFIG_DEFAULTS.keep_worktrees);
}

/** When the project's closed tickets lose their finished terminals. */
export function cleanupTerminals(project: Pick<Project, "cleanup">): CleanupTerminals {
  return project.cleanup?.terminals ?? CONFIG_DEFAULTS.cleanup.terminals;
}

/**
 * Shell snippet: remove the worktree `$1` from its clone, if it is one. A
 * folder already gone, or one that isn't a linked worktree (its `.git` is a
 * file), is left alone.
 */
const REMOVE_IF_WORKTREE_SCRIPT = ['[ -f "$1/.git" ] || exit 0', 'board_remove_worktree "$1"'].join(
  "\n",
);

/** The wait after a run's first failed cleaning; it doubles with each failure. */
export const CLEANUP_RETRY_MS = 60_000;
/** The longest wait between two tries of a run whose cleaning keeps failing. */
export const CLEANUP_RETRY_MAX_MS = 6 * 60 * 60_000;

/**
 * Runs whose cleaning failed, and when each may be tried again: a minute
 * after the first failure, doubling up to six hours, so one that keeps
 * failing isn't tried (and reported) on every dispatcher pass. Kept in
 * memory: a restart tries each once more.
 */
export class CleanupRetries {
  private readonly failed = new Map<string, { failures: number; next: number }>();

  /** Whether `run` may be tried at `now`. */
  due(run: string, now: Date): boolean {
    const entry = this.failed.get(run);
    return entry === undefined || now.getTime() >= entry.next;
  }

  /** Records a failure at `now`; returns the time of the next try. */
  fail(run: string, now: Date): Date {
    const failures = (this.failed.get(run)?.failures ?? 0) + 1;
    const wait = Math.min(CLEANUP_RETRY_MS * 2 ** (failures - 1), CLEANUP_RETRY_MAX_MS);
    const next = now.getTime() + wait;
    this.failed.set(run, { failures, next });
    return new Date(next);
  }

  /** How many times in a row it has failed. */
  failures(run: string): number {
    return this.failed.get(run)?.failures ?? 0;
  }

  succeed(run: string): void {
    this.failed.delete(run);
  }
}

export interface CleanupOptions {
  store: Store;
  runtime: NodeRuntime;
  now: () => Date;
  /** The latest node check; only runs on reachable nodes are cleaned. */
  reachability: NodesResponse | undefined;
  /** Runs whose cleaning failed, tried again only after a growing wait. */
  retries?: CleanupRetries;
}

/**
 * The project's runs that `cleanup` may clean now: runs of tickets in a
 * state with a `cleanup` effect for at least `keep_worktrees`, none of whose
 * runs is still under way, with a worktree or terminal and not yet cleaned.
 */
export function cleanupDue(store: Store, project: Project, now: Date): Run[] {
  const keep = keepWorktreesMs(project);
  const runs = store.runs().filter((r) => r.project === project.slug && r.ticket !== null);
  const due: Run[] = [];
  for (const ticket of store.tickets(project.slug)) {
    if (!hasEffect(project.workflow, ticket.status, "cleanup")) continue;
    const entered = store.enteredAt(project.slug, ticket.key) ?? ticket.updated;
    if (now.getTime() - Date.parse(entered) < keep) continue;
    const own = runs.filter((r) => r.ticket === ticket.key);
    if (own.some(isRunInProgress)) continue;
    due.push(
      ...own.filter(
        (r) =>
          r.cleaned_at === undefined &&
          (r.worktree !== null || (r.terminal !== null && r.terminal_cleaned_at === undefined)),
      ),
    );
  }
  return due;
}

/**
 * The project's runs whose terminal `cleanup` removes as their ticket
 * closes (`[cleanup] terminals = "at_close"`): finished runs of tickets in a
 * state with a `cleanup` effect, with a terminal not yet removed. A run
 * still under way keeps its terminal, whatever the ticket's other runs do.
 */
export function terminalsDue(store: Store, project: Project): Run[] {
  if (cleanupTerminals(project) !== "at_close") return [];
  const closed = new Set(
    store
      .tickets(project.slug)
      .filter((t) => hasEffect(project.workflow, t.status, "cleanup"))
      .map((t) => t.key),
  );
  return store
    .runs()
    .filter(
      (r) =>
        r.project === project.slug &&
        r.ticket !== null &&
        closed.has(r.ticket) &&
        !isRunInProgress(r) &&
        r.terminal !== null &&
        r.terminal_cleaned_at === undefined &&
        r.cleaned_at === undefined,
    );
}

/**
 * Removes the finished terminals of the project's closed tickets at once
 * ({@link terminalsDue}), on reachable nodes, and records
 * `terminal_cleaned_at`; their worktrees wait for {@link cleanupWorktrees}.
 * Removing a terminal also removes its tab in the Herdr app. Unreachable
 * nodes and failures are handled as there. Returns the runs whose terminal
 * went.
 */
export function cleanupClosedTerminals(
  options: CleanupOptions,
  project: Project,
  onError: (error: unknown) => void = () => {},
): Promise<Run[]> {
  const { store, runtime, now } = options;
  return cleanEach(options, terminalsDue(store, project), onError, {
    key: (run) => `${run.id}#terminal`,
    failure: (run) => `removing the terminal of run ${run.id} on ${run.node} failed`,
    async clean(run) {
      await removeRunTerminals(runtime, run);
      return store.updateRun(run.id, (current) =>
        current.terminal_cleaned_at === undefined
          ? { ...current, terminal_cleaned_at: now().toISOString() }
          : undefined,
      );
    },
  });
}

/**
 * Cleans the project's due runs ({@link cleanupDue}) on reachable nodes:
 * removes each one's worktree and its finished terminal, then records
 * `cleaned_at`. A run whose node is unreachable is tried again later; one
 * whose cleaning fails is tried again after a wait that grows with each
 * failure (`retries`), and each failure goes to `onError` once. Returns the
 * runs cleaned.
 */
export function cleanupWorktrees(
  options: CleanupOptions,
  project: Project,
  onError: (error: unknown) => void = () => {},
): Promise<Run[]> {
  const { store, runtime, now } = options;
  return cleanEach(options, cleanupDue(store, project, now()), onError, {
    key: (run) => run.id,
    failure: (run) => `cleaning up run ${run.id} on ${run.node} failed`,
    async clean(run) {
      if (run.worktree !== null) {
        const { must } = nodeCommands(runtime, run.node);
        await recordBranch(must, run);
        await must("worktree", guardedScript(REMOVE_IF_WORKTREE_SCRIPT, [run.worktree]));
      }
      if (run.terminal !== null && run.terminal_cleaned_at === undefined)
        await removeRunTerminals(runtime, run);
      return store.updateRun(run.id, (current) =>
        current.cleaned_at === undefined
          ? { ...current, cleaned_at: now().toISOString() }
          : undefined,
      );
    },
  });
}

/**
 * Removes the sandbox profile, git config and scratch folder of the project's ended runs
 * from reachable nodes (§7.12), and takes them off their records. An
 * unreachable node and a failure are handled as in {@link cleanupWorktrees}.
 */
export function cleanupRunFiles(
  options: CleanupOptions,
  project: Project,
  onError: (error: unknown) => void = () => {},
): Promise<Run[]> {
  const { store, runtime } = options;
  const due = store
    .runs()
    .filter(
      (r) =>
        r.project === project.slug &&
        !isRunInProgress(r) &&
        (r.sandbox_profile !== undefined || r.scratch !== undefined),
    );
  return cleanEach(options, due, onError, {
    key: (run) => `${run.id}#files`,
    failure: (run) => `removing what run ${run.id} left on ${run.node} failed`,
    async clean(run) {
      await removeRunFiles(runtime, run);
      return store.updateRun(
        run.id,
        ({ sandbox_profile: _, scratch: __, git_config: ___, ...rest }) => rest,
      );
    },
  });
}

/**
 * Records where the run's branch is before its worktree goes, whose reflog
 * says so until then (§7.12), for a ticket that is opened again. A branch
 * something else moved isn't recorded: its next run's preparation says so.
 */
async function recordBranch(must: Exec, run: Run): Promise<void> {
  if (run.kind !== "implement" || run.clone === undefined || run.ticket === null) return;
  await checkBranchHead(must, run.clone, run.ticket, knownBranch(run)).catch(() => undefined);
}

/** How {@link cleanEach} cleans one run, and names it. */
interface Cleaning {
  /** The run's key in `retries`. */
  key(run: Run): string;
  /** What a failure says, before the wait and the cause. */
  failure(run: Run): string;
  /** Cleans the run; returns it as it is afterwards. */
  clean(run: Run): Promise<Run>;
}

/**
 * Cleans each of `runs` whose node the latest check found reachable and
 * whose retry wait is over. A failure is recorded in `retries` and goes to
 * `onError` once. Returns the runs cleaned.
 */
async function cleanEach(
  options: CleanupOptions,
  runs: Run[],
  onError: (error: unknown) => void,
  cleaning: Cleaning,
): Promise<Run[]> {
  const { now, reachability, retries } = options;
  const reachable = new Set(
    reachability?.nodes.filter((n) => n.reachable === true).map((n) => n.node) ?? [],
  );
  const cleaned: Run[] = [];
  for (const run of runs) {
    if (!reachable.has(run.node)) continue;
    const key = cleaning.key(run);
    if (retries && !retries.due(key, now())) continue;
    try {
      cleaned.push(await cleaning.clean(run));
      retries?.succeed(key);
    } catch (error) {
      const next = retries?.fail(key, now());
      const message = error instanceof Error ? error.message : String(error);
      onError(
        new Error(
          `${cleaning.failure(run)}${next ? ` (trying again after ${next.toISOString()})` : ""}: ${message}`,
          { cause: error },
        ),
      );
    }
  }
  return cleaned;
}

/**
 * Removes a run's terminals on its node: those whose `board.run` label names
 * the run, not whatever holds the address the run recorded, which herdr-core
 * may since have given to an unrelated terminal (D90). A live one (a
 * resting agent) is ended first; one already gone is fine.
 */
async function removeRunTerminals(runtime: NodeRuntime, run: Run): Promise<void> {
  const terminals = await runtime.list(run.node, { [RUN_LABEL]: run.id });
  for (const terminal of terminals) {
    if (terminal.labels[RUN_LABEL] !== run.id) continue;
    await removeTerminal(runtime, terminal.address);
  }
}

/** Removes a terminal; one already gone is fine, one still live is ended first. */
async function removeTerminal(runtime: NodeRuntime, terminal: string): Promise<void> {
  const gone = (error: unknown) => error instanceof RuntimeError && error.kind === "not_found";
  try {
    await runtime.remove(terminal);
  } catch (error) {
    if (gone(error)) return;
    if (!(error instanceof RuntimeError && error.kind === "live")) throw error;
    await runtime.kill(terminal).catch((killed: unknown) => {
      if (!(killed instanceof RuntimeError && ["not_found", "finished"].includes(killed.kind)))
        throw killed;
    });
    await runtime.remove(terminal).catch((again: unknown) => {
      if (!gone(again)) throw again;
    });
  }
}
