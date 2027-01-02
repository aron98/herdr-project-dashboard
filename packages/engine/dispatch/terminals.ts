/** Removing runs' terminals on their nodes (§6.3, §7.1, §7.8). */
import type { Run } from "@herdr-board/core";
import { RUN_LABEL } from "../nodes/service.ts";
import { type NodeRuntime, RuntimeError } from "../runtime/types.ts";

/**
 * Removes a run's terminals on its node: those whose `board.run` label names
 * the run, not whatever holds the address the run recorded, which herdr-core
 * may since have given to an unrelated terminal (D90). A live one (a
 * resting agent) is ended first; one already gone is fine.
 */
export async function removeRunTerminals(
  runtime: NodeRuntime,
  run: Pick<Run, "id" | "node">,
): Promise<void> {
  const terminals = await runtime.list(run.node, { [RUN_LABEL]: run.id });
  for (const terminal of terminals) {
    if (terminal.labels[RUN_LABEL] !== run.id) continue;
    await removeTerminal(runtime, terminal.address);
  }
}

/** Removes a terminal; one already gone is fine, one still live is ended first. */
export async function removeTerminal(runtime: NodeRuntime, terminal: string): Promise<void> {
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
