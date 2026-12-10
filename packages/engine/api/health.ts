/**
 * `GET /v1/health` (§13.3): the engine's status, version and problems. Invalid
 * files come from the store (§5.6); unreachable nodes from the last node check
 * (§4.3), so answering calls no `hc`.
 */

import type { Health } from "@herdr-board/core";
import packageJson from "../package.json" with { type: "json" };
import { json } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

/** Set by `bun build --define` when the binary is compiled (`packages/engine/build.ts`). */
declare const BOARD_ENGINE_VERSION: string | undefined;

/** The engine's version: the release's, in a compiled binary; the package's from source. */
export const ENGINE_VERSION: string =
  typeof BOARD_ENGINE_VERSION === "string" ? BOARD_ENGINE_VERSION : packageJson.version;

export type { Health } from "@herdr-board/core";

export function health(context: ApiContext): Health {
  const invalidFiles = [
    ...context.store.problems(),
    ...(context.scheduler?.problems() ?? []),
    ...(context.settings?.problems() ?? []),
  ];
  const unreachableNodes = context.nodes?.unreachable() ?? [];
  const checkedAt = context.nodes?.latest()?.checked_at ?? null;
  return {
    status: invalidFiles.length + unreachableNodes.length === 0 ? "ok" : "degraded",
    version: ENGINE_VERSION,
    started_at: context.startedAt.toISOString(),
    node_reachability: checkedAt === null ? "unknown" : "checked",
    nodes_checked_at: checkedAt,
    problems: { invalid_files: invalidFiles, unreachable_nodes: unreachableNodes },
    restart_pending: context.settings?.restartPending() ?? [],
  };
}

export function healthRoutes(router: Router, context: ApiContext): void {
  router.get("/v1/health", () => json(health(context)));
}
