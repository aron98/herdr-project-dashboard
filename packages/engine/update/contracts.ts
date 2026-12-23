/**
 * Workers' `board` first (spec §4.6): which clients of agent runs the new
 * engine wouldn't serve. A switch waits for each: the `board` and the
 * `board-bridge` of every worker that is ready or has a run that hasn't
 * ended, and the bridge every such `omac` run exchanged its code with.
 */
import {
  type ContractRange,
  contractSkew,
  describeContractRange,
  isRunInProgress,
  type Run,
} from "@herdr-board/core";
import type { NodeContracts, NodesResponse } from "../nodes/service.ts";

/** A worker's client the switch waits for. */
export interface WaitingWorker {
  node: string;
  client: "board" | "board-bridge";
  /** The contract it speaks; `null` when no check of the node has said. */
  contract: number | null;
  /** What to do, as a sentence's end. */
  fix: string;
}

/** An `omac` run whose bridge the switch waits for. */
export interface WaitingRun {
  run: string;
  node: string;
  ticket: string | null;
  contract: number;
}

export interface WaitingClients {
  workers: WaitingWorker[];
  runs: WaitingRun[];
  /** No node check has answered yet, so nothing is known of the workers' clients. */
  unchecked?: true;
}

export interface ClientsInUse {
  /** The latest node check; `undefined` while none has answered. */
  nodes: NodesResponse | undefined;
  /** The contracts a node's clients spoke when it was last looked at. */
  contractsOf: (node: string) => NodeContracts | undefined;
  /** The runs of the board's projects. */
  runs: readonly Run[];
}

/**
 * The clients outside `range`, or `undefined` when every one is served.
 * While no node check has answered that can't be known, so it isn't
 * `undefined` either.
 */
export function waitingClients(
  range: ContractRange,
  version: string,
  use: ClientsInUse,
): WaitingClients | undefined {
  const outside = (contract: number) => contractSkew(contract, range) !== undefined;
  const live = use.runs.filter(isRunInProgress);
  const busy = new Set(live.map((run) => run.node));
  const workers: WaitingWorker[] = [];
  for (const node of use.nodes?.nodes ?? []) {
    if (!node.roles.includes("worker")) continue;
    if (node.ready !== true && !busy.has(node.node)) continue;
    const contracts = use.contractsOf(node.node);
    const control = node.runtime === null;
    if (contracts === undefined) {
      workers.push({
        node: node.node,
        client: "board",
        contract: null,
        fix: "it has a run and couldn't be checked: connect it, or end the run",
      });
      continue;
    }
    if (contracts.board !== null && outside(contracts.board)) {
      workers.push({
        node: node.node,
        client: "board",
        contract: contracts.board,
        fix: control
          ? `put v${version}'s board on the control machine`
          : `board nodes setup --on ${node.ssh?.host ?? "<its ssh host>"} --bin <v${version}'s board>`,
      });
    }
    if (contracts.bridge !== null && outside(contracts.bridge)) {
      workers.push({
        node: node.node,
        client: "board-bridge",
        contract: contracts.bridge,
        fix: `rebuild the skill there from a checkout of v${version} (omac/board-bridge/install/install.sh)`,
      });
    }
  }
  const runs: WaitingRun[] = [];
  for (const run of live) {
    if (run.bridge_contract === undefined || !outside(run.bridge_contract)) continue;
    runs.push({
      run: run.id,
      node: run.node,
      ticket: run.ticket,
      contract: run.bridge_contract,
    });
  }
  if (use.nodes === undefined) return { workers, runs, unchecked: true };
  return workers.length + runs.length === 0 ? undefined : { workers, runs };
}

/** The clients a switch waits for, in words. */
export function describeWaiting(
  version: string,
  range: ContractRange,
  waiting: WaitingClients,
): string {
  if (waiting.unchecked) {
    return `v${version} waits for the first check of the nodes, which says whether it serves their clients`;
  }
  const parts = [
    ...waiting.workers.map(
      (w) =>
        `${w.client} on ${w.node}${w.contract === null ? "" : ` (contract ${w.contract})`}: ${w.fix}`,
    ),
    ...waiting.runs.map(
      (r) =>
        `run ${r.run}${r.ticket === null ? "" : ` of ${r.ticket}`} on ${r.node}, whose board-bridge speaks contract ${r.contract}: it holds the update until it ends`,
    ),
  ];
  return (
    `v${version} serves contract ${describeContractRange(range)}, and waits for clients of ` +
    `agent runs outside it: ${parts.join("; ")}`
  );
}
