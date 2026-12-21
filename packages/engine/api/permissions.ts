/**
 * `GET /v1/permissions` (§7.12, §13.3): the permission sets, `default` and
 * `readonly` included, each with what it adds and the projects that
 * pre-approve it. Human token only: the route isn't marked for run tokens.
 */
import { permissionSetViews } from "@herdr-board/core";
import { json } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

export function permissionRoutes(router: Router, context: ApiContext): void {
  router.get("/v1/permissions", async () =>
    json({ sets: permissionSetViews(context.store.global, context.store.projects()) }),
  );
}
