/**
 * The `cleanup` effect (§6.3): once a ticket has stayed `keep_worktrees`
 * (§12.2, 7 days by default) in a state that has it (`done` and `cancelled`
 * in the default workflow), the engine removes the worktrees of its finished
 * runs and their finished terminals (§7.8), on their nodes. Branches stay.
 * Each run is cleaned once (`cleaned_at`); a run of a ticket reopened and
 * closed again is cleaned on its own.
 */
import {
  CONFIG_DEFAULTS,
  durationMs,
  isRunInProgress,
  type Project,
  type Run,
} from "@herdr-board/core";
import type { NodesResponse } from "../nodes/service.ts";
import { type NodeRuntime, RuntimeError } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
import { nodeCommands } from "./checkout.ts";
import { hasEffect } from "./integrate.ts";

/** The project's `keep_worktrees` in milliseconds. */
export function keepWorktreesMs(project: Pick<Project, "keep_worktrees">): number {
  return durationMs(project.keep_worktrees ?? CONFIG_DEFAULTS.keep_worktrees);
}

/**
 * Shell snippet: remove the worktree `$1` from its clone, if it is one. A
 * folder already gone, or one that isn't a linked worktree (its `.git` is a
 * file), is left alone.
 */
const REMOVE_IF_WORKTREE_SCRIPT = [
  '[ -f "$1/.git" ] || exit 0',
  'c=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir) || exit',
  'git --git-dir="$c" worktree remove --force "$1"',
].join("\n");

export interface CleanupOptions {
  store: Store;
  runtime: NodeRuntime;
  now: () => Date;
  /** The latest node check; only runs on reachable nodes are cleaned. */
  reachability: NodesResponse | undefined;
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
        (r) => r.cleaned_at === undefined && (r.worktree !== null || r.terminal !== null),
      ),
    );
  }
  return due;
}

/**
 * Cleans the project's due runs ({@link cleanupDue}) on reachable nodes:
 * removes each one's worktree and its finished terminal, then records
 * `cleaned_at`. A run whose node is unreachable, or whose cleaning fails,
 * is tried again later; failures go to `onError`. Returns the runs cleaned.
 */
export async function cleanupWorktrees(
  options: CleanupOptions,
  project: Project,
  onError: (error: unknown) => void = () => {},
): Promise<Run[]> {
  const { store, runtime, now, reachability } = options;
  const cleaned: Run[] = [];
  for (const run of cleanupDue(store, project, now())) {
    const reachable = reachability?.nodes.find((n) => n.node === run.node)?.reachable === true;
    if (!reachable) continue;
    try {
      if (run.worktree !== null) {
        const { must } = nodeCommands(runtime, run.node);
        await must("worktree", ["sh", "-c", REMOVE_IF_WORKTREE_SCRIPT, "sh", run.worktree]);
      }
      if (run.terminal !== null) await removeTerminal(runtime, run.terminal);
      cleaned.push(
        await store.updateRun(run.id, (current) =>
          current.cleaned_at === undefined
            ? { ...current, cleaned_at: now().toISOString() }
            : undefined,
        ),
      );
    } catch (error) {
      onError(error);
    }
  }
  return cleaned;
}

/** Removes a run's terminal; one already gone is fine, one still live is ended first. */
async function removeTerminal(runtime: NodeRuntime, terminal: string): Promise<void> {
  const gone = (error: unknown) => error instanceof RuntimeError && error.kind === "not_found";
  try {
    await runtime.remove(terminal);
  } catch (error) {
    if (gone(error)) return;
    if (!(error instanceof RuntimeError && error.kind === "live")) throw error;
    await runtime.kill(terminal);
    await runtime.remove(terminal).catch((again: unknown) => {
      if (!gone(again)) throw again;
    });
  }
}
