/**
 * `GET /v1/nodes` (§13.3): nodes, roles, reachability, running agents per
 * node, and the SSH entries `board nodes connect` needs. Each request checks
 * the nodes afresh.
 */
import { json } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

export function nodesRoutes(router: Router, context: ApiContext): void {
  const nodes = context.nodes;
  if (!nodes) return;
  router.get("/v1/nodes", async () => json(await nodes.check()));
}
