/**
 * `GET /v1/health` (§13.3): the engine's status, version and problems. Invalid
 * files come from the store (§5.6); unreachable nodes are added with the node
 * runtime (M5).
 */
import packageJson from "../package.json" with { type: "json" };
import type { StoreProblem } from "../store/load.ts";
import { json } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

/** The engine's version. */
export const ENGINE_VERSION: string = packageJson.version;

export interface Health {
  /** `ok` with no problems, `degraded` otherwise. The engine runs either way. */
  status: "ok" | "degraded";
  version: string;
  /** When the server started, ISO 8601. */
  started_at: string;
  problems: {
    /** Files that couldn't be loaded: paths are relative to the data folder, except the global `workflow.toml`'s. */
    invalid_files: StoreProblem[];
    /** Nodes the engine can't reach (§4.3). */
    unreachable_nodes: { node: string; message: string }[];
  };
}

export function health(context: ApiContext): Health {
  const invalidFiles = [...context.store.problems()];
  const unreachableNodes: Health["problems"]["unreachable_nodes"] = [];
  return {
    status: invalidFiles.length + unreachableNodes.length === 0 ? "ok" : "degraded",
    version: ENGINE_VERSION,
    started_at: context.startedAt.toISOString(),
    problems: { invalid_files: invalidFiles, unreachable_nodes: unreachableNodes },
  };
}

export function healthRoutes(router: Router, context: ApiContext): void {
  router.get("/v1/health", () => json(health(context)));
}
