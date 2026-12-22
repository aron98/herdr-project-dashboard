/**
 * The issue sync's endpoints (§13.3, §14.1), for the human token only:
 * a project's sync status, linking it to a GitHub repository's issues (or a
 * dry run of that), unlinking it, syncing it now, and settling a conflict.
 */

import type { Project } from "@herdr-board/core";
import { linkRequest, type SyncService } from "../sync/service.ts";
import { ticketDetail } from "../views/tickets.ts";
import { ApiError, badRequest, json, readJson } from "./errors.ts";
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

  router.post("/v1/projects/:slug/sync/now", async ({ params, request }) => {
    const text = await request.text();
    const body = text.trim() === "" ? {} : parseObject(text);
    const keys = body.export ?? [];
    if (!Array.isArray(keys) || !keys.every((k) => typeof k === "string")) {
      throw badRequest("invalid_request", "export must be a list of ticket keys", {
        field: "export",
      });
    }
    return json({ sync: service().syncNow(params.slug as string, keys) }, 202);
  });

  router.post("/v1/tickets/:key/sync/resolve", async ({ params, request }) => {
    const { field, take } = parseObject(await request.text());
    if (typeof field !== "string" || field === "") {
      throw badRequest("invalid_request", "field is required", { field: "field" });
    }
    if (take !== "board" && take !== "github") {
      throw badRequest("invalid_request", "take must be board or github", { field: "take" });
    }
    const key = params.key as string;
    const ticket = await service().resolve(key, field, take);
    const project = context.store.projectOfKey(key) as Project;
    const sync = service().ticketSync(project.slug, key);
    return json({ ...ticketDetail(context.store, project, ticket), ...(sync ? { sync } : {}) });
  });
}

function parseObject(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw badRequest("invalid_json", "the request body isn't valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw badRequest("invalid_request", "the request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}
