/**
 * Sign-off of a ticket's elevation (§7.12, §13.3): the person approves or
 * refuses sets (`POST /v1/tickets/:key/permissions/approve` and `refuse`,
 * human token only), and an implementation run asks for more for its own
 * ticket (`…/request`, its run token only).
 */
import type { Project, Ticket } from "@herdr-board/core";
import { RunActionError } from "../dispatch/actions.ts";
import { approveSets, ElevationError, refuseSets, requestSets } from "../dispatch/elevation.ts";
import { itemSets } from "../views/elevation.ts";
import { ticketDetail } from "../views/tickets.ts";
import { ApiError, badRequest, forbidden, json, notFound, readJson } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

/** HTTP status of each {@link ElevationError} and {@link RunActionError} code; 409 for others. */
const STATUS: Record<string, number> = {
  not_requested: 400,
  unknown_permission_set: 400,
  node_unavailable: 503,
};

export function elevationRoutes(router: Router, context: ApiContext): void {
  const { store } = context;
  const now = () => context.now?.() ?? new Date();

  const ticketOr404 = (key: string): { project: Project; ticket: Ticket } => {
    const project = store.projectOfKey(key);
    const ticket = project && store.ticket(project.slug, key);
    if (!project || !ticket) throw notFound(`unknown ticket: ${key}`, { ticket: key });
    return { project, ticket };
  };

  /** The sets the person named, else those the ticket's `elevation` item asks for, if it has one. */
  const chosen = async (request: Request, project: Project, ticket: Ticket) =>
    setsOf(await body(request), false) ?? itemSets(store, project, ticket, now());

  router.post("/v1/tickets/:key/permissions/approve", async ({ params, request }) => {
    const { project, ticket } = ticketOr404(params.key as string);
    const sets = await chosen(request, project, ticket);
    const granted = await answering(() => approveSets(store, project, ticket, sets, now()));
    const current = store.ticket(project.slug, ticket.key) ?? ticket;
    return json({ ...ticketDetail(store, project, current), approved: granted });
  });

  router.post("/v1/tickets/:key/permissions/refuse", async ({ params, request }) => {
    const { project, ticket } = ticketOr404(params.key as string);
    const sets = await chosen(request, project, ticket);
    const result = await answering(() => refuseSets(store, project, ticket, sets, now()));
    return json({ ...ticketDetail(store, project, result.ticket), refused: result.sets });
  });

  router.post(
    "/v1/tickets/:key/permissions/request",
    async ({ params, request, caller }) => {
      if (caller?.type !== "run") {
        throw forbidden(
          "only an implementation run asks for more: the person adds a set to the ticket",
          "run_token_required",
        );
      }
      const run = store.run(caller.run.id) ?? caller.run;
      if (run.kind !== "implement") {
        throw forbidden(`a ${run.kind} run can't ask for permission sets`, "run_token_refused", {
          run: run.id,
        });
      }
      ticketOr404(params.key as string);
      const value = await body(request);
      const sets = setsOf(value, true) as string[];
      const reason = value.reason;
      if (typeof reason !== "string" || reason.trim() === "") {
        throw badRequest("invalid_request", "a request says why the ticket needs the sets", {
          field: "reason",
        });
      }
      const runtime = context.runtime;
      if (!runtime) throw new ApiError(503, "unavailable", "the engine has no node runtime");
      const result = await answering(() =>
        requestSets({ store, runtime, now }, run, sets, reason.trim()),
      );
      return json({ run: result.run, granted: result.granted, requested: result.requested });
    },
    { runToken: true },
  );
}

/** The request's object; an empty body is `{}`. */
async function body(request: Request): Promise<Record<string, unknown>> {
  if (request.body === null) return {};
  const value = await readJson(request);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw badRequest("invalid_request", "the request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

/** `sets` of a request: a list of names with at least one, or `undefined` when it may be left out. */
function setsOf(value: Record<string, unknown>, required: boolean): string[] | undefined {
  const { sets } = value;
  if (sets === undefined && !required) return undefined;
  if (!Array.isArray(sets) || sets.length === 0 || !sets.every((s) => typeof s === "string")) {
    throw badRequest("invalid_request", "sets is a list of permission set names", {
      field: "sets",
    });
  }
  return sets as string[];
}

async function answering<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof ElevationError || error instanceof RunActionError) {
      throw new ApiError(STATUS[error.code] ?? 409, error.code, error.message, {
        ...error.details,
      });
    }
    throw error;
  }
}
