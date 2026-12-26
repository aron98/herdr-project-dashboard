/**
 * The read endpoints (§13.3): pulse, inbox, projects, effective workflow,
 * board, ticket search, one ticket, its transitions and its history.
 */

import { relative } from "node:path";
import {
  CONTRACT_HEADER,
  PROJECTLESS_ITEMS_CONTRACT,
  type Project,
  parseContractHeader,
  profileNames,
  type Ticket,
  type TicketType,
} from "@herdr-board/core";
import { ticketCapacity } from "../dispatch/placement.ts";
import { type Integration, integrationOf } from "../forge/integration.ts";
import { Topology } from "../nodes/topology.ts";
import type { Store } from "../store/store.ts";
import { board } from "../views/board.ts";
import { inboxEntries, inboxItems } from "../views/inbox.ts";
import { pulse } from "../views/pulse.ts";
import { searchTickets, ticketDetail, ticketTransitions, unknownTypes } from "../views/tickets.ts";
import { badRequest, forbidden, json, notFound } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";
import { projectSettingsView } from "./settings.ts";

/** A project's settings as the API shows them: the file's values and the slug (§12.2). */
export type ProjectSettings = Omit<Project, "workflow">;

/** A project in `GET /v1/projects`: its settings and how it integrates (§8.5, §13.3). */
export type ProjectEntry = ProjectSettings & { integration: Integration };

export function readRoutes(router: Router, context: ApiContext): void {
  const { store } = context;
  const now = () => context.now?.() ?? new Date();

  /**
   * The inbox, for the client that asks: one older than items without a
   * project (the update items, the pool's `accounts_exhausted`) breaks on
   * them and gets none (§4.6).
   */
  const itemsFor = (request: Request, at: Date) => {
    const items = inboxItems(store, at, context.updater?.items());
    const contract = parseContractHeader(request.headers.get(CONTRACT_HEADER)) ?? 1;
    return contract >= PROJECTLESS_ITEMS_CONTRACT ? items : items.filter((i) => i.project !== null);
  };

  router.get("/v1/pulse", ({ request }) => {
    const at = now();
    const nextRunOf = context.nextRunOf ?? context.scheduler?.nextRunOf ?? (() => null);
    return json(pulse(store, itemsFor(request, at), nextRunOf, at));
  });

  router.get(
    "/v1/inbox",
    ({ request, url, caller }) => {
      const slug = url.searchParams.get("project");
      // A chat reads the inbox of its project only (§13.2).
      if (caller?.type === "run" && slug !== caller.run.project) {
        throw forbidden(
          `run ${caller.run.id} may only read the inbox of its own project: add ?project=${caller.run.project}`,
          "run_token_refused",
          { run: caller.run.id },
        );
      }
      if (slug !== null) project(slug);
      // Items without a project are in the unfiltered inbox only (§11).
      const at = now();
      const items = itemsFor(request, at).filter((i) => slug === null || i.project === slug);
      return json({ items: inboxEntries(items, store, at) });
    },
    { chatToken: true },
  );

  router.get("/v1/projects", () =>
    json({
      projects: store
        .projects()
        .map(
          (p): ProjectEntry => ({ ...settings(p), integration: integrationOf(p, store.global) }),
        ),
    }),
  );

  router.get(
    "/v1/projects/:slug",
    async ({ params, caller }) => {
      // A run reads its project, not the file behind it (§12.5).
      if (caller?.type === "run") return json({ project: settings(project(params.slug)) });
      const text = await store.projectText(project(params.slug).slug);
      const { slug, workflow: _, ...config } = project(params.slug);
      return json(projectSettingsView(context, slug, config, text));
    },
    { runToken: true, chatToken: true },
  );

  router.get(
    "/v1/projects/:slug/workflow",
    ({ params }) => {
      return json(workflowView(store, project(params.slug)));
    },
    { chatToken: true },
  );

  router.get(
    "/v1/projects/:slug/board",
    ({ params }) => json(board(store, project(params.slug), now())),
    { chatToken: true },
  );

  router.get(
    "/v1/projects/:slug/tickets",
    ({ params, url }) => {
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
    },
    { chatToken: true },
  );

  router.get(
    "/v1/tickets/:key",
    ({ params }) => {
      const { project: p, ticket } = findTicket(params.key);
      const sync = context.sync?.ticketSync(p.slug, ticket.key);
      return json({ ...ticketDetail(store, p, ticket), ...(sync ? { sync } : {}) });
    },
    { runToken: true, chatToken: true },
  );

  router.get(
    "/v1/tickets/:key/transitions",
    ({ params }) => {
      const { project: p, ticket } = findTicket(params.key);
      const capacity =
        context.capacity?.(p, ticket) ??
        ticketCapacity(
          store,
          context.nodes?.topology ?? Topology.fromConfig(store.global),
          p,
          ticket,
        );
      return json(ticketTransitions(store, p, ticket, capacity, now()));
    },
    { chatToken: true },
  );

  router.get(
    "/v1/tickets/:key/history",
    async ({ params }) => {
      const { project: p, ticket } = findTicket(params.key);
      const history = (await store.ticketHistory(p.slug, ticket.key)) ?? [];
      return json({ ticket: ticket.key, history });
    },
    { chatToken: true },
  );

  function project(slug: string | undefined): Project {
    const p = slug === undefined ? undefined : store.project(slug);
    if (!p) throw notFound(`unknown project: ${slug}`, { project: slug });
    return p;
  }

  function findTicket(key: string | undefined): { project: Project; ticket: Ticket } {
    return findTicketOr404(store, key);
  }
}

/**
 * The ticket with `key` and its project, or a 404. A ticket whose file can't
 * be loaded is a 404 whose details list the file's problems (§5.6).
 */
export function findTicketOr404(
  store: Store,
  key: string | undefined,
): { project: Project; ticket: Ticket } {
  const found = key === undefined ? undefined : store.findTicket(key);
  if (found) return found;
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

/** `GET /v1/projects/:slug/workflow`: the effective workflow and where it comes from. */
export function workflowView(store: Store, p: Project) {
  return {
    project: p.slug,
    workflow: p.workflow,
    /** Whether the project has its own `workflow.toml`; otherwise it is shown read-only (§3.1). */
    customised: store.hasProjectWorkflow(p.slug),
    /** Whether the global `workflow.toml` replaces parts of the built-in one (§6.4). */
    global: store.hasGlobalWorkflow,
    /** The agent profiles the project can use, for the editor's effects (§3.1, §6.4). */
    profiles: profileNames(store.global, p),
  };
}

/** A project's settings as the API shows them (§12.2). */
export function settings(project: Project): ProjectSettings {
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
