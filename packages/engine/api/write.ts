/**
 * The write endpoints for the person (§13.3), with the human token: create
 * and change projects and tickets, move tickets (actor `human`, §6.2),
 * replace a project's workflow (validated, §6.4) and dismiss inbox items.
 *
 * Every write goes through the store's queue (§5.6) and is committed with the
 * author `human`; tickets a workflow change moves are committed as `system`.
 */
import {
  canTransition,
  checkDependsOn,
  dismissInboxItem,
  isValidParentType,
  type Project,
  type ProjectConfig,
  type State,
  type Ticket,
  TicketSchema,
  type TicketType,
  WorkflowFileSchema,
} from "@herdr-board/core";
import { ticketCapacity } from "../dispatch/placement.ts";
import { Topology } from "../nodes/topology.ts";
import type { Store, WriteProblem } from "../store/store.ts";
import { inboxItems, pruneStoredInbox } from "../views/inbox.ts";
import { ticketDetail, transitionContext } from "../views/tickets.ts";
import { ApiError, badRequest, json, notFound, readJson } from "./errors.ts";
import { findTicketOr404, settings, workflowView } from "./read.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

/** Ticket fields the person sets when creating or changing a ticket. */
export const EDITABLE_TICKET_FIELDS = [
  "type",
  "title",
  "body",
  "parent",
  "depends_on",
  "labels",
  "priority",
  "risk",
  "agent",
  "not_before",
  "due",
] as const;

export function writeRoutes(router: Router, context: ApiContext): void {
  const { store } = context;
  const now = () => context.now?.() ?? new Date();

  router.post("/v1/projects", async ({ request }) => {
    const body = await readObject(request);
    const { slug, ...config } = body;
    if (typeof slug !== "string") {
      throw invalid("invalid_project", "a project needs a slug", [
        { field: "slug", message: "required, a lower-case id" },
      ]);
    }
    const project = await store.createProject(slug, config as ProjectConfig, "human");
    return json({ project: settings(project) }, 201);
  });

  router.patch("/v1/projects/:slug", async ({ params, request }) => {
    const slug = projectOr404(store, params.slug).slug;
    const patch = await readObject(request);
    if ("slug" in patch && patch.slug !== slug) {
      throw invalid("invalid_settings", "a project's slug can't change", [
        { field: "slug", message: "the slug is the project's folder and can't change" },
      ]);
    }
    const { slug: _, ...rest } = patch;
    const project = await store.writeProjectSettings(
      slug,
      (current) => mergePatch(current, rest) as ProjectConfig,
      "human",
    );
    return json({ project: settings(project) });
  });

  router.put("/v1/projects/:slug/workflow", async ({ params, request }) => {
    const slug = projectOr404(store, params.slug).slug;
    const body = await readObject(request);
    const parsed = WorkflowFileSchema.safeParse(body.workflow);
    if (!parsed.success) {
      throw invalid(
        "invalid_workflow",
        "the workflow is invalid",
        parsed.error.issues.map((issue) => ({
          field: ["workflow", ...issue.path.map(String)].join("."),
          message: issue.message,
        })),
      );
    }
    const at = now();
    const moved = await store.writeWorkflow(slug, parsed.data, "human", at);
    // The moves raised notices; drop the ones that no longer hold (§11).
    if (moved.length > 0) await pruneStoredInbox(store, at);
    return json({
      ...workflowView(store, projectOr404(store, slug)),
      moved: moved.map(({ key, from, to }) => ({ ticket: key, from, to })),
    });
  });

  router.post("/v1/projects/:slug/tickets", async ({ params, request }) => {
    const project = projectOr404(store, params.slug);
    const body = await readObject(request);
    const at = now().toISOString();
    const ticket = await store.createTicket(
      project.slug,
      (key) => {
        const current = projectOr404(store, project.slug);
        const status = createStatus(current, body.status);
        // `null` leaves a field out, as it clears one in a change.
        const fields = Object.fromEntries(
          Object.entries(ticketFields(body, ["status"])).filter(([, v]) => v !== null),
        );
        const draft = { ...fields, key, status, body: fields.body ?? "", created: at, updated: at };
        return checkTicket(store, current, draft, undefined);
      },
      "human",
    );
    return json(detail(store, project.slug, ticket), 201);
  });

  router.patch("/v1/tickets/:key", async ({ params, request }) => {
    const project = ticketProjectOr404(store, params.key);
    const patch = await readObject(request);
    if ("status" in patch) {
      throw invalid("invalid_ticket", "change a ticket's state with its transition", [
        { field: "status", message: "use POST /v1/tickets/:key/transition" },
      ]);
    }
    const fields = ticketFields(patch, []);
    const at = now().toISOString();
    const ticket = await store.updateTicket(
      project.slug,
      params.key as string,
      (current) => {
        const next: Record<string, unknown> = { ...current };
        for (const [field, value] of Object.entries(fields)) {
          if (value === null) delete next[field];
          else next[field] = value;
        }
        next.updated = at;
        return checkTicket(store, projectOr404(store, project.slug), next, current);
      },
      "human",
    );
    return json(detail(store, project.slug, ticket));
  });

  router.post("/v1/tickets/:key/transition", async ({ params, request }) => {
    const project = ticketProjectOr404(store, params.key);
    const body = await readObject(request);
    const to = body.to;
    if (typeof to !== "string" || to === "") {
      throw badRequest("invalid_request", "the target state is required", { field: "to" });
    }
    const at = now();
    const ticket = await store.updateTicket(
      project.slug,
      params.key as string,
      (current) => {
        const p = projectOr404(store, project.slug);
        const capacity =
          context.capacity?.(p, current) ??
          ticketCapacity(
            store,
            context.nodes?.topology ?? Topology.fromConfig(store.global),
            p,
            current,
          );
        const check = canTransition(
          current,
          to,
          { type: "human" },
          transitionContext(store, p, current, capacity, at),
        );
        if (!check.allowed) {
          throw new ApiError(
            409,
            "transition_rejected",
            `${current.key} can't move from ${current.status} to ${to}: ${check.reasons
              .map((r) => r.message)
              .join("; ")}`,
            { ticket: current.key, from: current.status, to, reasons: check.reasons },
          );
        }
        return { ...current, status: to, updated: at.toISOString() };
      },
      "human",
    );
    return json(detail(store, project.slug, ticket));
  });

  router.post("/v1/inbox/:id/dismiss", async ({ params }) => {
    const id = params.id as string;
    const at = now();
    let dismissedAt = at.toISOString();
    /** The project whose inbox lost an item, when this call dismissed it. */
    let project: string | undefined;
    await store.updateInbox((current) => {
      const already = current.dismissed.find((d) => d.id === id);
      if (already) {
        dismissedAt = already.at;
        return undefined;
      }
      const items = inboxItems(store, at);
      const result = dismissInboxItem(items, current.dismissed, id, at);
      if (!result.ok) {
        if (result.code === "not_found") throw notFound(result.reason, { id });
        throw new ApiError(409, "not_dismissible", result.reason, { id });
      }
      project = items.find((i) => i.id === id)?.project;
      return { ...current, dismissed: result.dismissed };
    });
    await pruneStoredInbox(store, at);
    // Views following the feed (the pulse's ⚑, other inbox views) reload the
    // project's inbox; the feed has no inbox kind of its own (D54).
    if (project !== undefined) store.changes.record({ kind: "project", project });
    return json({ id, dismissed_at: dismissedAt });
  });
}

/**
 * The project a ticket key belongs to, by its prefix, for a write to that
 * ticket. The ticket itself is looked up inside the store's queue, after a
 * pending hand edit of its file is handled, so a ticket deleted by hand is a
 * 409 `ticket_deleted` there, not a 404 here (§5.6, §13.3).
 */
function ticketProjectOr404(store: Store, key: string | undefined): Project {
  const owner = key === undefined ? undefined : store.projectOfKey(key);
  if (owner) return owner;
  return findTicketOr404(store, key).project;
}

function projectOr404(store: Store, slug: string | undefined): Project {
  const p = slug === undefined ? undefined : store.project(slug);
  if (!p) throw notFound(`unknown project: ${slug}`, { project: slug });
  return p;
}

function detail(store: Store, slug: string, ticket: Ticket) {
  return ticketDetail(store, projectOr404(store, slug), ticket);
}

function invalid(code: string, message: string, problems: readonly WriteProblem[]): ApiError {
  return badRequest(code, message, { problems });
}

/** A request body that must be a JSON object. */
async function readObject(request: Request): Promise<Record<string, unknown>> {
  const body = await readJson(request);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw badRequest("invalid_request", "the request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

/**
 * The editable ticket fields of a request body (`null` clears a field).
 * Others are refused, except those in `also`, which the caller handles.
 */
function ticketFields(
  body: Record<string, unknown>,
  also: readonly string[],
): Record<string, unknown> {
  const unknown = Object.keys(body).filter(
    (f) => !(EDITABLE_TICKET_FIELDS as readonly string[]).includes(f) && !also.includes(f),
  );
  if (unknown.length > 0) {
    throw invalid(
      "invalid_ticket",
      `these fields can't be set here: ${unknown.join(", ")}`,
      unknown.map((field) => ({ field, message: "not an editable ticket field" })),
    );
  }
  const fields: Record<string, unknown> = {};
  for (const f of EDITABLE_TICKET_FIELDS) if (f in body) fields[f] = body[f];
  return fields;
}

/**
 * The state a new ticket starts in: `status` if given, which must be a
 * `todo` state, so creating a ticket never skips a transition's guards.
 * Without it, the first `todo` state that doesn't notify (`triage` is for
 * discovered tickets, §6.4), else the first `todo` state.
 */
function createStatus(project: Project, status: unknown): string {
  const todo = project.workflow.states.filter((s) => s.category === "todo");
  if (status === undefined || status === null) {
    const quiet = todo.find((s: State) => !(s.on_enter ?? []).some((e) => e.effect === "notify"));
    const first = quiet ?? todo[0];
    if (!first) throw new Error(`project ${project.slug}'s workflow has no todo state`);
    return first.id;
  }
  if (typeof status !== "string" || !todo.some((s) => s.id === status)) {
    throw invalid("invalid_ticket", "a new ticket starts in a todo state", [
      {
        field: "status",
        message: `must be one of the workflow's todo states: ${todo.map((s) => s.id).join(", ")}`,
      },
    ]);
  }
  return status;
}

/**
 * Validates a new or changed ticket (§5.2): its fields, its parent (a loaded
 * ticket of a higher type), its children's types after a type change, and
 * that `depends_on` creates no cycle. Returns it as a {@link Ticket}.
 */
function checkTicket(
  store: Store,
  project: Project,
  candidate: Record<string, unknown>,
  previous: Ticket | undefined,
): Ticket {
  const parsed = TicketSchema.safeParse(candidate);
  if (!parsed.success) {
    throw invalid(
      "invalid_ticket",
      "the ticket is invalid",
      parsed.error.issues.map((issue) => ({
        ...(issue.path.length > 0 ? { field: issue.path.map(String).join(".") } : {}),
        message: issue.message,
      })),
    );
  }
  const ticket = parsed.data;
  const tickets = store.tickets(project.slug);
  const problems: WriteProblem[] = [];
  if (ticket.parent != null && ticket.parent !== previous?.parent) {
    const parent = tickets.find((t) => t.key === ticket.parent);
    if (!parent) {
      problems.push({ field: "parent", message: `no ticket ${ticket.parent} in ${project.slug}` });
    } else if (!isValidParentType(ticket.type, parent.type)) {
      problems.push({
        field: "parent",
        message: `a ${ticket.type} can't have a ${parent.type} as its parent`,
      });
    }
  } else if (ticket.parent != null && ticket.type !== previous?.type) {
    const parent = tickets.find((t) => t.key === ticket.parent);
    if (parent && !isValidParentType(ticket.type, parent.type)) {
      problems.push({
        field: "type",
        message: `a ${ticket.type} can't have a ${parent.type} as its parent`,
      });
    }
  }
  if (previous && ticket.type !== previous.type) {
    const wrong = tickets.filter(
      (t) => t.parent === ticket.key && !isValidParentType(t.type, ticket.type as TicketType),
    );
    if (wrong.length > 0) {
      problems.push({
        field: "type",
        message: `a ${ticket.type} can't be the parent of ${wrong.map((t) => t.key).join(", ")}`,
      });
    }
  }
  const deps = ticket.depends_on ?? [];
  if (deps.join("\n") !== (previous?.depends_on ?? []).join("\n")) {
    const cycle = checkDependsOn(tickets, ticket.key, deps);
    if (!cycle.ok) problems.push({ field: "depends_on", message: cycle.reason });
  }
  if (problems.length > 0) throw invalid("invalid_ticket", "the ticket is invalid", problems);
  return ticket;
}

/**
 * JSON merge patch (RFC 7396): objects merge field by field, `null` removes
 * a field, anything else replaces it.
 */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isObject(patch)) return patch;
  const result: Record<string, unknown> = isObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else {
      // An own property, even for `__proto__`, so a body can't change a prototype.
      Object.defineProperty(result, key, {
        value: mergePatch(result[key], value),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return result;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
