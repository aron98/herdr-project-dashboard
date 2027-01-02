/**
 * Endpoints of runs (§13.3): `POST /v1/tickets/:key/submit`, with the run
 * token of the ticket's implementation run (§7.6, §13.2);
 * `POST /v1/tickets/:key/reviews`, with its review run's (§8.2); a ticket's runs;
 * and the person's actions on a run (§7.8): restart, cancel, take over.
 */
import type { ListedRun, Run } from "@herdr-board/core";
import { handoffWait } from "../dispatch/accounts.ts";
import { cancelRun, RunActionError, takeOver } from "../dispatch/actions.ts";
import { waitsForHandoff } from "../dispatch/handoff.ts";
import { integrateOptions } from "../dispatch/integrate.ts";
import { submitReview } from "../dispatch/review.ts";
import { restartable } from "../dispatch/standing.ts";
import { SubmitError, submitRun } from "../dispatch/submit.ts";
import { ticketDetail } from "../views/tickets.ts";
import { ApiError, badRequest, forbidden, json, notFound, readJson } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";

/** HTTP status of each {@link SubmitError} code. */
const SUBMIT_STATUS: Record<string, number> = {
  not_submittable: 403,
  already_submitted: 409,
  no_worktree: 409,
  transition_rejected: 409,
  node_unavailable: 503,
  invalid_review: 400,
  not_in_review: 409,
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
        context.tracker?.submitted(run.id);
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

  router.post(
    "/v1/tickets/:key/reviews",
    async ({ params, request, caller }) => {
      if (caller?.type !== "run") {
        throw forbidden("only a review run's token can submit a review", "run_token_required");
      }
      const body = await readJson(request);
      const run = store.run(caller.run.id) ?? caller.run;
      if (submitting.has(run.id)) {
        throw new ApiError(409, "already_submitted", `run ${run.id} is submitting already`, {
          run: run.id,
        });
      }
      submitting.add(run.id);
      try {
        const result = await submitReview(
          store,
          integrateOptions(store, context.runtime, context.nodes?.topology, context.github),
          run,
          params.key as string,
          body,
          now(),
        );
        context.tracker?.submitted(run.id);
        const project = store.project(run.project);
        return json({
          ...(project ? ticketDetail(store, project, result.ticket) : { ticket: result.ticket }),
          run: result.run,
          review: result.review,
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

  router.get(
    "/v1/tickets/:key/runs",
    ({ params }) => {
      const key = params.key as string;
      const project = store.projectOfKey(key);
      if (!project || !store.ticket(project.slug, key)) {
        throw notFound(`unknown ticket: ${key}`, { ticket: key });
      }
      const runs = store
        .runs()
        .filter((r) => r.project === project.slug && r.ticket === key)
        .sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
      // The hand-offs that wait, and until when (§7.11), as the dispatcher last found them.
      const waits = store.accounts?.waiting() ?? [];
      const listed: ListedRun[] = runs.map((run) => {
        const again = restartable(store, run) ? { restartable: true as const } : {};
        if (run.limit === undefined || !waitsForHandoff(store, project, run)) {
          return { ...run, ...again };
        }
        const wait = waits.find((w) => w.handoff && w.run === run.id);
        return { ...run, ...again, handoff_wait: handoffWait(run, wait) };
      });
      return json({ runs: listed });
    },
    { chatToken: true },
  );

  const runOr404 = (id: string | undefined): Run => {
    const run = id === undefined ? undefined : store.run(id);
    if (!run) throw notFound(`unknown run: ${id}`, { run: id });
    return run;
  };
  const actionOptions = () => {
    const runtime = context.runtime;
    if (!runtime) throw new ApiError(503, "unavailable", "the engine has no node runtime");
    return { store, runtime, now };
  };
  const acting = async <T>(action: () => Promise<T>): Promise<T> => {
    // Runs left from before are reconciled first (§7.8), so the action
    // sees their states as they are.
    await context.tracker?.reconciled?.();
    try {
      return await action();
    } catch (error) {
      if (error instanceof RunActionError) {
        throw new ApiError(ACTION_STATUS[error.code] ?? 409, error.code, error.message, {
          ...error.details,
        });
      }
      throw error;
    }
  };

  router.post("/v1/runs/:id/restart", async ({ params }) => {
    const run = runOr404(params.id);
    const dispatcher = context.dispatcher;
    if (!dispatcher || !context.runtime) {
      throw new ApiError(503, "unavailable", "the engine can't start runs");
    }
    const result = await acting(() => dispatcher.restart(run));
    return json({
      run: result.run,
      previous: store.run(run.id) ?? run,
      ...("error" in result ? { error: result.error } : {}),
      ...("reason" in result ? { error: result.reason } : {}),
    });
  });

  router.post("/v1/runs/:id/cancel", async ({ params }) => {
    const run = runOr404(params.id);
    const options = actionOptions();
    return json({ run: await acting(() => cancelRun(options, run)) });
  });

  router.post("/v1/runs/:id/take-over", async ({ params }) => {
    const run = runOr404(params.id);
    const options = actionOptions();
    const result = await acting(() => takeOver(options, run));
    const project = store.project(run.project);
    return json({
      ...(project ? ticketDetail(store, project, result.ticket) : { ticket: result.ticket }),
      run: result.run,
    });
  });
}

/** HTTP status of each {@link RunActionError} code. */
const ACTION_STATUS: Record<string, number> = {
  run_starting: 409,
  not_restartable: 409,
  at_capacity: 409,
  accounts_exhausted: 409,
  cannot_take_over: 409,
  not_cancellable: 409,
  not_latest: 409,
  no_target: 409,
  needs_sign_off: 409,
  unknown_permission_set: 409,
  needs_sandbox: 409,
  needs_ssh_remote: 409,
  chat_run: 409,
  agent_signed_out: 409,
  node_unavailable: 503,
};
