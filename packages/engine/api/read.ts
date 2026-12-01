/**
 * The read endpoints (§13.3): pulse, inbox, projects, effective workflow,
 * board, ticket search, one ticket and its transitions.
 */

import { relative } from "node:path";
import { isRunInProgress, type Project, type Ticket, type TicketType } from "@herdr-board/core";
import { board } from "../views/board.ts";
import { inboxEntries, inboxItems } from "../views/inbox.ts";
import { pulse } from "../views/pulse.ts";
import { effectiveSettings } from "../views/settings.ts";
import { searchTickets, ticketDetail, ticketTransitions, unknownTypes } from "../views/tickets.ts";
import { badRequest, json, notFound } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

/** A project's settings as the API shows them: the file's values and the slug (§12.2). */
export type ProjectSettings = Omit<Project, "workflow">;

export function readRoutes(router: Router, context: ApiContext): void {
  const { store } = context;
  const now = () => context.now?.() ?? new Date();

  router.get("/v1/pulse", () => {
    const at = now();
    return json(pulse(store, inboxItems(store, at), context.nextRunOf ?? (() => null), at));
  });

  router.get("/v1/inbox", ({ url }) => {
    const slug = url.searchParams.get("project");
    if (slug !== null) project(slug);
    const items = inboxItems(store, now()).filter((i) => slug === null || i.project === slug);
    return json({ items: inboxEntries(items, store) });
  });

  router.get("/v1/projects", () => json({ projects: store.projects().map(settings) }));

  router.get("/v1/projects/:slug", ({ params }) =>
    json({ project: settings(project(params.slug)) }),
  );

  router.get("/v1/projects/:slug/workflow", ({ params }) => {
    const p = project(params.slug);
    return json({
      project: p.slug,
      workflow: p.workflow,
      /** Whether the project has its own `workflow.toml`; otherwise it is shown read-only (§3.1). */
      customised: store.hasProjectWorkflow(p.slug),
      /** Whether the global `workflow.toml` replaces parts of the built-in one (§6.4). */
      global: store.hasGlobalWorkflow,
    });
  });

  router.get("/v1/projects/:slug/board", ({ params }) =>
    json(board(store, project(params.slug), now())),
  );

  router.get("/v1/projects/:slug/tickets", ({ params, url }) => {
    const p = project(params.slug);
    const status = listParam(url, "status");
    const type = listParam(url, "type");
    const wrong = unknownTypes(type);
    if (wrong.length > 0) {
      throw badRequest("invalid_query", `unknown ticket type: ${wrong.join(", ")}`, {
        type: wrong,
      });
    }
    const q = url.searchParams.get("q") ?? "";
    return json({
      tickets: searchTickets(store, p, { status, type: type as TicketType[], q }),
    });
  });

  router.get("/v1/tickets/:key", ({ params }) => {
    const { project: p, ticket } = findTicket(params.key);
    return json(ticketDetail(store, p, ticket));
  });

  router.get("/v1/tickets/:key/transitions", ({ params }) => {
    const { project: p, ticket } = findTicket(params.key);
    const capacity = context.capacity?.(p) ?? projectCapacity(context, p);
    return json(ticketTransitions(store, p, ticket, capacity, now()));
  });

  function project(slug: string | undefined): Project {
    const p = slug === undefined ? undefined : store.project(slug);
    if (!p) throw notFound(`unknown project: ${slug}`, { project: slug });
    return p;
  }

  function findTicket(key: string | undefined): { project: Project; ticket: Ticket } {
    const found = key === undefined ? undefined : store.findTicket(key);
    if (found) return found;
    // A ticket whose file can't be loaded: say why (§5.6).
    const owner = key === undefined ? undefined : store.projectOfKey(key);
    const path =
      owner && key !== undefined
        ? relative(store.dataDir, store.folder.ticket(owner.slug, key))
        : undefined;
    const problems = store.problems().filter((p) => p.path === path);
    throw notFound(`unknown ticket: ${key}`, {
      ticket: key,
      ...(problems.length > 0 ? { problems } : {}),
    });
  }
}

function settings(project: Project): ProjectSettings {
  const { workflow: _, ...rest } = project;
  return rest;
}

/** A query parameter given once with commas, or several times. */
function listParam(url: URL, name: string): string[] {
  return url.searchParams
    .getAll(name)
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter((v) => v !== "");
}

/**
 * The `capacity` guard's project limit (§7.4): implementation runs in progress
 * against `max_agents`. Node limits come with the node runtime (M5).
 */
function projectCapacity(context: ApiContext, project: Project): true | string {
  const limit = effectiveSettings(context.store, project).maxAgents;
  const running = context.store
    .runs()
    .filter(
      (r) => r.project === project.slug && r.kind === "implement" && isRunInProgress(r),
    ).length;
  return running < limit || `the project's limit of ${limit} agents is reached`;
}
