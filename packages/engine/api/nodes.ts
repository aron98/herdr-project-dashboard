/**
 * `GET /v1/nodes` (§13.3): nodes, roles, reachability, running agents per
 * node, and the SSH entries `board nodes connect` needs. Each request asks
 * herdr-core afresh for reachability and running agents; readiness is the
 * periodic check's (every 30 s), so a hanging worker can't hold it up (D89).
 */
import { json } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

export function nodesRoutes(router: Router, context: ApiContext): void {
  const nodes = context.nodes;
  if (!nodes) return;
  router.get("/v1/nodes", async () => json(await nodes.current()));
}
