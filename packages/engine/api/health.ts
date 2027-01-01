/**
 * `GET /v1/health` (§13.3): the engine's status, version, contract (§4.6) and problems. Invalid
 * files come from the store (§5.6); unreachable nodes from the last node check
 * (§4.3), so answering calls no `hc`.
 */

import { relative } from "node:path";
import { type Health, type InvalidFile, unknownRequestedSets } from "@herdr-board/core";
import { unusedNodeProblems } from "../settings/patch.ts";
import { slashPath } from "../store/watch.ts";
import { ENGINE_CONTRACT } from "./contract.ts";
import { json } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

export type { Health } from "@herdr-board/core";
export { ENGINE_VERSION } from "./version.ts";

export function health(context: ApiContext): Health {
  const engine = context.contract ?? ENGINE_CONTRACT;
  const invalidFiles = [
    ...context.store.problems(),
    ...(context.scheduler?.problems() ?? []),
    ...(context.settings?.problems() ?? []),
    // Invalid sync records: their projects' sync waits (§14.5).
    ...(context.sync?.problems() ?? []),
    // A project's clone for a node config.toml no longer declares (§12.5).
    ...unusedNodeProblems(context.store.global, context.store.projects(), (slug) =>
      slashPath(relative(context.store.dataDir, context.store.folder.projectFile(slug))),
    ),
    ...unknownSetProblems(context),
  ];
  const unreachableNodes = context.nodes?.unreachable() ?? [];
  const forges = [
    ...(context.github?.problems() ?? []),
    ...(context.pullRequests?.problems() ?? []),
    ...(context.sync?.forgeProblems() ?? []),
  ];
  const stoppedParts = context.parts?.problems() ?? [];
  const checkedAt = context.nodes?.latest()?.checked_at ?? null;
  return {
    status:
      invalidFiles.length + unreachableNodes.length + forges.length + stoppedParts.length === 0
        ? "ok"
        : "degraded",
    version: engine.version,
    contract: engine.contract,
    min_contract: engine.min_contract,
    data_format: context.store.migration.to,
    ...(context.updater
      ? {
          update: {
            ...context.updater.health(),
            ...(context.gate?.isClosed ? { changes_held: true } : {}),
          },
        }
      : {}),
    started_at: context.startedAt.toISOString(),
    node_reachability: checkedAt === null ? "unknown" : "checked",
    nodes_checked_at: checkedAt,
    problems: {
      invalid_files: invalidFiles,
      unreachable_nodes: unreachableNodes,
      ...(context.github ? { forges } : {}),
      ...(stoppedParts.length > 0 ? { stopped_parts: stoppedParts } : {}),
    },
    restart_pending: context.settings?.restartPending() ?? [],
  };
}

/**
 * The open tickets that ask for a permission set the config doesn't define
 * (§5.2): their runs wait, and the engine's status names them. A ticket in a
 * `done` or `cancelled` state has no runs to wait, so it isn't named.
 */
function unknownSetProblems(context: ApiContext): InvalidFile[] {
  const { store } = context;
  const problems: InvalidFile[] = [];
  for (const project of store.projects()) {
    const category = new Map(project.workflow.states.map((s) => [s.id, s.category]));
    for (const ticket of store.tickets(project.slug)) {
      const c = category.get(ticket.status);
      if (c === "done" || c === "cancelled") continue;
      const unknown = unknownRequestedSets(ticket, store.global);
      if (unknown.length === 0) continue;
      problems.push({
        path: slashPath(relative(store.dataDir, store.folder.ticket(project.slug, ticket.key))),
        field: "permissions",
        message: `${ticket.key} asks for unknown permission set${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}: its runs wait until config.toml defines ${unknown.length === 1 ? "it" : "them"} or the ticket stops asking`,
      });
    }
  }
  return problems;
}

export function healthRoutes(router: Router, context: ApiContext): void {
  router.get("/v1/health", async () => {
    // `[github]` as it is now, its key files as they were at most a few
    // seconds ago (`HEALTH_STATE_MS`): every view polls this.
    await context.github?.recentState();
    return json(health(context));
  });
}
