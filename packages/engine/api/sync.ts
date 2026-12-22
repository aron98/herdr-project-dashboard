/**
 * The issue sync's endpoints (§13.3, §14.1), for the human token only:
 * a project's sync status, linking it to a GitHub repository's issues (or a
 * dry run of that), and unlinking it.
 */
import { linkRequest, type SyncService } from "../sync/service.ts";
import { ApiError, json, readJson } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

export function syncRoutes(router: Router, context: ApiContext): void {
  const service = (): SyncService => {
    if (!context.sync) {
      throw new ApiError(503, "sync_unavailable", "the issue sync isn't running in this engine");
    }
    return context.sync;
  };

  router.get("/v1/projects/:slug/sync", ({ params }) =>
    json({ sync: service().status(params.slug as string) }),
  );

  router.post("/v1/projects/:slug/sync/link", async ({ params, request }) => {
    const body = await readJson(request);
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new ApiError(400, "invalid_request", "the request body must be a JSON object");
    }
    const result = await service().link(
      params.slug as string,
      linkRequest(body as Record<string, unknown>),
    );
    return "would" in result ? json(result) : json(result, 202);
  });

  router.post("/v1/projects/:slug/sync/unlink", async ({ params }) =>
    json({ sync: await service().unlink(params.slug as string) }),
  );
}
