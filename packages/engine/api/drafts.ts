/**
 * Planning runs and drafts (§9.1, §13.3):
 *
 * - `POST /v1/projects/:slug/plan` starts a planning run for the person's
 *   prompt;
 * - `POST /v1/drafts`, with a planning run's token, submits its draft
 *   (`board draft submit`);
 * - `GET /v1/drafts/:id` reads a draft; `POST /v1/drafts/:id/accept` creates
 *   its checked tickets in a `todo` state; `DELETE /v1/drafts/:id` discards it.
 */
import {
  acceptedDraftTickets,
  checkDraft,
  type Draft,
  type DraftProblem,
  DraftSubmissionSchema,
  type DraftTicket,
  draftTickets,
  newDraftId,
  type Run,
} from "@herdr-board/core";
import { removePlanWorktree } from "../dispatch/checkout.ts";
import { PlanError, startPlanRun } from "../dispatch/plan.ts";
import type { NodesResponse } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import type { Store } from "../store/store.ts";
import { ApiError, badRequest, forbidden, json, notFound, readJson } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";
import { createStatus } from "./write.ts";

/** HTTP status of each {@link PlanError} code. */
const PLAN_STATUS: Record<PlanError["code"], number> = {
  node_unavailable: 503,
  at_capacity: 409,
};

export function draftRoutes(router: Router, context: ApiContext): void {
  const { store } = context;
  const now = () => context.now?.() ?? new Date();
  /** Planning runs start one at a time, so two can't both pass the capacity check. */
  let starting: Promise<unknown> = Promise.resolve();
  /** Runs whose draft is being written, so one run can't submit two at once. */
  const submitting = new Set<string>();

  router.post("/v1/projects/:slug/plan", async ({ params, request }) => {
    const project = store.project(params.slug as string);
    if (!project) throw notFound(`unknown project: ${params.slug}`, { project: params.slug });
    const body = await readObject(request);
    const prompt = body.prompt;
    if (typeof prompt !== "string" || prompt.trim() === "") {
      throw badRequest("invalid_request", "a planning run needs a prompt", { field: "prompt" });
    }
    const { runtime, configDir, engineUrl } = context;
    if (!runtime || configDir === undefined || engineUrl === undefined) {
      throw new ApiError(503, "unavailable", "the engine has no node runtime to start runs");
    }
    const topology = context.nodes?.topology ?? Topology.fromConfig(store.global);
    let reachability: NodesResponse | undefined = context.nodes?.latest();
    if (reachability === undefined && context.nodes) {
      reachability = await context.nodes.check().catch(() => undefined);
    }
    const start = starting.then(() =>
      startPlanRun(
        {
          store,
          runtime,
          topology,
          configDir,
          engineUrl: engineUrl(),
          now,
          reachability,
          ...(context.delivery ? { delivery: context.delivery } : {}),
        },
        store.project(project.slug) ?? project,
        prompt,
      ),
    );
    starting = start.catch(() => {});
    try {
      const result = await start;
      if (result.started) {
        result.delivered.catch((error: unknown) => console.error(`run ${result.run.id}:`, error));
      }
      return json({ run: result.run }, 201);
    } catch (error) {
      if (error instanceof PlanError) {
        throw new ApiError(PLAN_STATUS[error.code], error.code, error.message, error.details);
      }
      throw error;
    }
  });

  router.post(
    "/v1/drafts",
    async ({ request, caller }) => {
      if (caller?.type !== "run") {
        throw forbidden("only a planning run's token can submit a draft", "run_token_required");
      }
      const run = store.run(caller.run.id) ?? caller.run;
      if (run.kind !== "plan") {
        throw forbidden(`run ${run.id} isn't a planning run`, "not_submittable", { run: run.id });
      }
      if (run.submitted_at !== undefined || submitting.has(run.id)) {
        throw new ApiError(409, "already_submitted", `run ${run.id} has already submitted`, {
          run: run.id,
          ...(run.submitted_at !== undefined ? { submitted_at: run.submitted_at } : {}),
        });
      }
      const tickets = parseTickets(await readJson(request));
      const project = store.project(run.project);
      if (!project) throw notFound(`unknown project: ${run.project}`, { project: run.project });
      const problems = checkDraft(tickets, store.tickets(project.slug));
      if (problems.length > 0) throw invalidDraft(problems);
      submitting.add(run.id);
      try {
        const at = now();
        const prompt = run.prompt ?? "";
        const draft: Draft = {
          id: newDraftId(prompt, at, (id) => store.draft(id) !== undefined),
          project: project.slug,
          run: run.id,
          prompt,
          created: at.toISOString(),
          tickets,
        };
        await store.createDraft(draft, `agent:${run.id}`);
        const updated = await store.updateRun(run.id, (current) => ({
          ...current,
          summary: `draft ${draft.id}: ${count(tickets)}`,
          submitted_at: at.toISOString(),
        }));
        // A planner already resting is `submitted` now (§7.8).
        context.tracker?.submitted(run.id);
        return json({ draft, run: updated }, 201);
      } finally {
        submitting.delete(run.id);
      }
    },
    { runToken: true },
  );

  router.get("/v1/drafts/:id", ({ params }) => {
    return json({ draft: draftOr404(store, params.id) });
  });

  router.post("/v1/drafts/:id/accept", async ({ params, request }) => {
    const id = params.id as string;
    const draft = draftOr404(store, id);
    const text = await request.text();
    let edited: DraftTicket[] | undefined;
    if (text.trim() !== "") {
      const body = parseObject(text);
      const unknown = Object.keys(body).filter((k) => k !== "tickets");
      if (unknown.length > 0) {
        throw invalidDraft(unknown.map((field) => ({ field, message: "not a field of a draft" })));
      }
      if (body.tickets !== undefined) edited = parseTickets({ tickets: body.tickets });
    }
    const at = now().toISOString();
    let refs: string[] = [];
    const tickets = await store.acceptDraft(
      draft.project,
      id,
      (current) => {
        const accepted = acceptedDraftTickets(edited ?? current.tickets);
        if (!accepted.ok) throw invalidDraft(accepted.problems);
        refs = accepted.value.map((t) => t.ref);
        return {
          count: accepted.value.length,
          make: (keys) => {
            const project = store.project(current.project);
            if (!project) throw notFound(`unknown project: ${current.project}`);
            const made = draftTickets(accepted.value, {
              keys,
              status: createStatus(project, undefined),
              at,
              existing: store.tickets(project.slug),
            });
            if (!made.ok) throw invalidDraft(made.problems);
            return made.value;
          },
        };
      },
      "human",
    );
    cleanUp(context, store.run(draft.run));
    return json({
      draft: id,
      project: draft.project,
      tickets,
      keys: Object.fromEntries(refs.map((ref, i) => [ref, tickets[i]?.key])),
    });
  });

  router.delete("/v1/drafts/:id", async ({ params }) => {
    const id = params.id as string;
    const draft = draftOr404(store, id);
    await store.deleteDraft(draft.project, id, "human");
    cleanUp(context, store.run(draft.run));
    return json({ id, deleted: true });
  });
}

function draftOr404(store: Store, id: string | undefined): Draft {
  const draft = id === undefined ? undefined : store.draft(id);
  if (!draft) throw notFound(`unknown draft: ${id}`, { draft: id });
  return draft;
}

/**
 * Removes the planning run's worktree once its draft is accepted or
 * discarded (§9.1), in the background; a failure is only logged.
 */
function cleanUp(context: ApiContext, run: Run | undefined): void {
  if (!run?.worktree || !context.runtime) return;
  removePlanWorktree(context.runtime, run.node, run.worktree).catch((error: unknown) =>
    console.error(`run ${run.id}: couldn't remove its worktree:`, error),
  );
}

/** The tickets of a submission (`{ tickets }`), or a 400 `invalid_draft`. */
function parseTickets(body: unknown): DraftTicket[] {
  const parsed = DraftSubmissionSchema.safeParse(body);
  if (!parsed.success) {
    throw invalidDraft(
      parsed.error.issues.map((issue) => ({
        ...(issue.path.length > 0 ? { field: issue.path.map(String).join(".") } : {}),
        message: issue.message,
      })),
    );
  }
  return parsed.data.tickets;
}

function invalidDraft(problems: readonly DraftProblem[]): ApiError {
  return badRequest("invalid_draft", "the draft is invalid", { problems });
}

async function readObject(request: Request): Promise<Record<string, unknown>> {
  return parseObject(await request.text());
}

function parseObject(text: string): Record<string, unknown> {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw badRequest("invalid_json", "the request body is not valid JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw badRequest("invalid_request", "the request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

/** "3 tickets", counting the whole tree. */
function count(tickets: readonly DraftTicket[]): string {
  let n = 0;
  const walk = (list: readonly DraftTicket[]) => {
    for (const t of list) {
      n++;
      walk(t.children ?? []);
    }
  };
  walk(tickets);
  return `${n} ticket${n === 1 ? "" : "s"}`;
}
