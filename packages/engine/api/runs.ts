/**
 * Endpoints of runs (§13.3): `POST /v1/tickets/:key/submit`, with the run
 * token of the ticket's implementation run (§7.6, §13.2).
 */
import { SubmitError, submitRun } from "../dispatch/submit.ts";
import { ticketDetail } from "../views/tickets.ts";
import { ApiError, badRequest, forbidden, json, readJson } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

/** HTTP status of each {@link SubmitError} code. */
const SUBMIT_STATUS: Record<string, number> = {
  not_submittable: 403,
  already_submitted: 409,
  no_worktree: 409,
  transition_rejected: 409,
  node_unavailable: 503,
};

export function runRoutes(router: Router, context: ApiContext): void {
  const { store } = context;
  const now = () => context.now?.() ?? new Date();
  /** Runs whose submission is under way, so two at once can't both move the ticket. */
  const submitting = new Set<string>();

  router.post(
    "/v1/tickets/:key/submit",
    async ({ params, request, caller }) => {
      if (caller?.type !== "run") {
        throw forbidden("only an implementation run's token can submit", "run_token_required");
      }
      const body = await readJson(request);
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        throw badRequest("invalid_request", "the request body must be a JSON object");
      }
      const summary = (body as { summary?: unknown }).summary;
      if (typeof summary !== "string" || summary.trim() === "") {
        throw badRequest("invalid_request", "a submission needs a one-line summary", {
          field: "summary",
        });
      }
      const runtime = context.runtime;
      if (!runtime) {
        throw new ApiError(503, "unavailable", "the engine has no node runtime to check the work");
      }
      const run = store.run(caller.run.id) ?? caller.run;
      if (submitting.has(run.id)) {
        throw new ApiError(409, "already_submitted", `run ${run.id} is submitting already`, {
          run: run.id,
        });
      }
      submitting.add(run.id);
      try {
        const result = await submitRun(
          store,
          runtime,
          run,
          params.key as string,
          // One line (§7.7): line breaks become spaces.
          summary.trim().replace(/\s*\n\s*/g, " "),
          now(),
        );
        const project = store.project(run.project);
        return json({
          ...(project ? ticketDetail(store, project, result.ticket) : { ticket: result.ticket }),
          run: result.run,
          commits: result.commits,
        });
      } catch (error) {
        if (error instanceof SubmitError) {
          throw new ApiError(SUBMIT_STATUS[error.code] ?? 409, error.code, error.message, {
            ...error.details,
          });
        }
        throw error;
      } finally {
        submitting.delete(run.id);
      }
    },
    { runToken: true },
  );
}
