/**
 * Pausing and deleting projects (§7.1, §13.3), for the person only:
 *
 * - `POST /v1/projects/:slug/pause` and `resume`, and `POST /v1/pause` and
 *   `/v1/resume` for everything;
 * - `GET /v1/projects/:slug/removal` shows what a project holds, and
 *   `DELETE /v1/projects/:slug` deletes it, once its name and what was shown
 *   are confirmed.
 */
import { isRunInProgress, type PauseResult, type Project } from "@herdr-board/core";
import type { ProjectRemover } from "../projects/removal.ts";
import { ApiError, badRequest, json, notFound, readJson } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

export function projectRoutes(router: Router, context: ApiContext): void {
  const { store, dispatcher, tracker, scheduler } = context;
  const now = () => context.now?.() ?? new Date();

  const projectOr404 = (slug: string | undefined): Project => {
    const project = slug === undefined ? undefined : store.project(slug);
    if (!project) throw notFound(`unknown project: ${slug}`, { project: slug });
    return project;
  };

  const remover = (): Pick<ProjectRemover, "preview" | "remove"> => {
    if (!context.remover) {
      throw new ApiError(503, "unavailable", "the engine can't delete projects");
    }
    return context.remover;
  };

  /** Pauses the project, or everything without one, and ends its agents when asked to. */
  const pause = async (slug: string | undefined, end: boolean): Promise<PauseResult> => {
    if (end && !dispatcher?.endPaused) {
      throw new ApiError(503, "unavailable", "the engine can't end agents");
    }
    await store.pauses.pause(slug, now(), end);
    const paused = (slug === undefined ? store.pauses.of("") : store.pauseOf(slug)) ?? null;
    if (!end) {
      const running = store
        .runs()
        .filter((r) => isRunInProgress(r) && (slug === undefined || r.project === slug))
        .map(({ id, ticket, node }) => ({ run: id, ticket, node }));
      return { paused, running };
    }
    // Which agents are left from before is known once their nodes were asked (§7.8).
    await tracker?.reconciled?.();
    const slugs = slug === undefined ? store.projects().map((p) => p.slug) : [slug];
    const left = await Promise.all(slugs.map((s) => dispatcher?.endPaused?.(s) ?? []));
    return { paused, running: left.flat() };
  };

  const resume = async (slug: string | undefined): Promise<PauseResult> => {
    store.pauses.requireUsable();
    if (slug !== undefined && store.pauses.all() !== undefined) {
      throw new ApiError(
        409,
        "all_paused",
        "everything is paused; resume everything first (board resume)",
        { project: slug },
      );
    }
    // Times that passed until now were in the pause: they aren't made up for (§10).
    await scheduler?.tick();
    await store.pauses.resume(slug);
    return { paused: null, running: [] };
  };

  router.post("/v1/pause", async ({ request, keepOpen }) => {
    const end = await readEnd(request);
    keepOpen?.();
    return json(await pause(undefined, end));
  });
  router.post("/v1/resume", async () => json(await resume(undefined)));

  router.post("/v1/projects/:slug/pause", async ({ params, request, keepOpen }) => {
    const { slug } = projectOr404(params.slug);
    const end = await readEnd(request);
    keepOpen?.();
    return json(await pause(slug, end));
  });
  router.post("/v1/projects/:slug/resume", async ({ params }) =>
    json(await resume(projectOr404(params.slug).slug)),
  );

  router.get("/v1/projects/:slug/removal", async ({ params, keepOpen }) => {
    const { slug } = projectOr404(params.slug);
    // It asks each node for its branches, and fetches there.
    keepOpen?.();
    return json(await remover().preview(slug));
  });

  router.delete("/v1/projects/:slug", async ({ params, request, keepOpen }) => {
    const { slug } = projectOr404(params.slug);
    const body = await readObject(request, ["name", "seen", "close_pull_requests"]);
    const { name, seen, close_pull_requests: close = false } = body;
    if (typeof name !== "string") {
      throw badRequest("invalid_request", "deleting a project needs its name", { field: "name" });
    }
    if (seen !== undefined && typeof seen !== "string") {
      throw badRequest("invalid_request", "seen must be a text", { field: "seen" });
    }
    if (typeof close !== "boolean") {
      throw badRequest("invalid_request", "close_pull_requests must be true or false", {
        field: "close_pull_requests",
      });
    }
    keepOpen?.();
    await tracker?.reconciled?.();
    return json(await remover().remove(slug, { name, seen, closePullRequests: close }));
  });
}

/** `{"agents": "finish" | "end"}`: whether the running agents are ended; they finish when left out. */
async function readEnd(request: Request): Promise<boolean> {
  const { agents = "finish" } = await readObject(request, ["agents"]);
  if (agents !== "finish" && agents !== "end") {
    throw badRequest("invalid_request", 'agents must be "finish" or "end"', { field: "agents" });
  }
  return agents === "end";
}

async function readObject(
  request: Request,
  fields: readonly string[],
): Promise<Record<string, unknown>> {
  const body = await readJson(request);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw badRequest("invalid_request", "the body must be a JSON object");
  }
  const unknown = Object.keys(body).find((field) => !fields.includes(field));
  if (unknown !== undefined) {
    throw badRequest("invalid_request", `unknown field: ${unknown}`, { field: unknown });
  }
  return body as Record<string, unknown>;
}
