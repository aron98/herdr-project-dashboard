/**
 * A paused project (§7.1): what "end them now" does to its agents. The pause
 * keeps up to when a run must have started for its agent to be ended, so a
 * worker that can't be reached, or an engine restart, only delays it: every
 * dispatcher pass goes on until no such agent is left, or the pause is lifted.
 */
import { type EndingRun, isRunInProgress, isRunResting, type Run } from "@herdr-board/core";
import { RUN_LABEL } from "../nodes/service.ts";
import type { Topology } from "../nodes/topology.ts";
import type { NodeRuntime, TerminalInfo } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
import { openChatRun } from "./chat.ts";
import { reachableNodes } from "./reachable.ts";
import { endedByPause, PROJECT_LABEL } from "./start.ts";
import { removeTerminal } from "./terminals.ts";

export interface PauseEnderOptions {
  store: Store;
  runtime: NodeRuntime;
  topology: Topology;
  now: () => Date;
  /** Ends a chat as the person does (§9.3). */
  endChat?: ((chat: string) => Promise<unknown>) | undefined;
  onError: (error: unknown) => void;
}

export class PauseEnder {
  /** Runs known to have no live terminal any more; looked up again after a restart. */
  private readonly done = new Set<string>();
  /** The work under way, by project: the API's and a pass's are one. */
  private readonly working = new Map<string, Promise<EndingRun[]>>();

  constructor(private readonly options: PauseEnderOptions) {}

  /**
   * Ends the agents the project's pause is to end, where their nodes can be
   * reached. Resolves with the runs whose agent couldn't be ended yet.
   */
  end(project: string): Promise<EndingRun[]> {
    if (this.options.store.pauses.endBefore(project) === undefined) return Promise.resolve([]);
    const before = this.working.get(project);
    const work = (before ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.endNow(project))
      .finally(() => {
        if (this.working.get(project) === work) this.working.delete(project);
      });
    this.working.set(project, work);
    return work;
  }

  private async endNow(project: string): Promise<EndingRun[]> {
    const { store, runtime, topology, onError } = this.options;
    const before = store.pauses.endBefore(project);
    if (before === undefined) return [];
    const meant = () =>
      store
        .runs()
        .filter(
          (r) =>
            r.project === project && Date.parse(r.started_at) <= before && !this.done.has(r.id),
        );
    const reachable = new Set(
      await reachableNodes(
        runtime,
        topology,
        meant().map((r) => r.node),
      ),
    );

    const chats = new Set(meant().flatMap((r) => (r.chat === undefined ? [] : [r.chat])));
    for (const chat of chats) {
      const run = openChatRun(store, chat);
      // One reopened since goes on.
      if (run === undefined || Date.parse(run.started_at) > before) continue;
      if (run.terminal !== null && !reachable.has(run.node)) continue;
      await this.options.endChat?.(chat).catch(onError);
    }

    // Taken before the listing, so one that gets its terminal meanwhile isn't taken for gone.
    const runs = meant();
    const terminals = new Map<string, TerminalInfo[]>();
    for (const node of reachable) {
      try {
        for (const terminal of await runtime.list(node, { [PROJECT_LABEL]: project })) {
          const id = terminal.labels[RUN_LABEL];
          if (id !== undefined) terminals.set(id, [...(terminals.get(id) ?? []), terminal]);
        }
      } catch (error) {
        reachable.delete(node);
        onError(error);
      }
    }

    const left: EndingRun[] = [];
    for (const run of runs) {
      // A start sees the pause after its next step, and ends itself.
      const isStarting = isRunInProgress(run) && run.terminal === null;
      let isEnded = false;
      if (!isStarting && reachable.has(run.node)) {
        try {
          isEnded = await this.endAgent(run, terminals.get(run.id) ?? []);
        } catch (error) {
          onError(error);
        }
      }
      if (isEnded) this.done.add(run.id);
      else if (isRunInProgress(run) || terminals.has(run.id)) {
        left.push({ run: run.id, ticket: run.ticket, node: run.node });
      }
    }
    return left;
  }

  /** Ends a run and removes its terminals; of one that ended before, only an agent still at rest. */
  private async endAgent(run: Run, terminals: readonly TerminalInfo[]): Promise<boolean> {
    const { store, runtime, now } = this.options;
    // A chat is ended as a chat (above); one that couldn't be is tried again.
    if (run.chat !== undefined && isRunInProgress(run)) return false;
    // The run ends first, so nothing takes the end of its agent for a failure.
    await store.updateRun(run.id, (current) =>
      isRunInProgress(current)
        ? endedByPause(current, now())
        : isRunResting(current)
          ? withoutRest(current)
          : undefined,
    );
    for (const terminal of terminals) {
      if (isRunInProgress(run) || terminal.state === "live") {
        await removeTerminal(runtime, terminal.address);
      }
    }
    return true;
  }
}

/** A stopped run whose agent is ended can't go on any more (§7.8). */
function withoutRest({ rested: _, ...run }: Run): Run {
  return run;
}
