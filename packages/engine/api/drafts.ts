/**
 * Planning runs and drafts (§9.1, §13.3):
 *
 * - `POST /v1/projects/:slug/plan` starts a planning run for the person's
 *   prompt;
 * - `POST /v1/drafts`, with a planning run's token, submits its draft
 *   (`board draft submit`); with a chat run's, one of its proposals (§9.3);
 * - `GET /v1/drafts/:id` reads a draft; `POST /v1/drafts/:id/accept` creates
 *   its checked tickets in a `todo` state; `DELETE /v1/drafts/:id` discards it.
 */
import {
  acceptedDraftTickets,
  CHAT_MAX_DRAFTS,
  ChatDraftSubmissionSchema,
  checkDraft,
  type Draft,
  type DraftProblem,
  DraftSubmissionSchema,
  type DraftTicket,
  draftPermissionSets,
  draftTickets,
  isBuiltinPermissionSet,
  newChatDraftId,
  newDraftId,
  type Run,
  requestableSets,
  withDraftPermissions,
} from "@herdr-board/core";
import { removePlanWorktree } from "../dispatch/checkout.ts";
import { PlanError } from "../dispatch/plan.ts";
import type { Store } from "../store/store.ts";
import { ApiError, badRequest, forbidden, json, notFound, readJson } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";
import { createStatus } from "./write.ts";

/** HTTP status of each {@link PlanError} code. */
const PLAN_STATUS: Record<PlanError["code"], number> = {
  node_unavailable: 503,
  at_capacity: 409,
  accounts_exhausted: 409,
  project_paused: 409,
};

export function draftRoutes(router: Router, context: ApiContext): void {
  const { store } = context;
  const now = () => context.now?.() ?? new Date();
  /** Runs whose draft is being written, so one run can't submit two at once. */
  const submitting = new Set<string>();
  /** The chats' drafts being written, in turn. */
  let chatDrafts: Promise<unknown> = Promise.resolve();

  router.post("/v1/projects/:slug/plan", async ({ params, request }) => {
    const project = store.project(params.slug as string);
    if (!project) throw notFound(`unknown project: ${params.slug}`, { project: params.slug });
    const body = await readObject(request);
    const prompt = body.prompt;
    if (typeof prompt !== "string" || prompt.trim() === "") {
      throw badRequest("invalid_request", "a planning run needs a prompt", { field: "prompt" });
    }
    const dispatcher = context.dispatcher;
    if (!dispatcher || !context.runtime) {
      throw new ApiError(503, "unavailable", "the engine can't start runs");
    }
    try {
      // In the dispatcher's turn, so the capacity check can't race a pass
      // or a restart (§7.4, D60).
      const result = await dispatcher.plan(project, prompt);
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
        throw forbidden(
          "only a planning run's or a chat's token can submit a draft",
          "run_token_required",
        );
      }
      const run = store.run(caller.run.id) ?? caller.run;
      if (run.kind === "chat") {
        const body = await readJson(request);
        // One at a time, so two at once can't both be the last one allowed.
        const submitted = chatDrafts.then(() => submitChatDraft(context, run, body, now()));
        chatDrafts = submitted.catch(() => {});
        return json({ draft: await submitted, run }, 201);
      }
      if (run.kind !== "plan") {
        throw forbidden(`run ${run.id} isn't a planning run`, "not_submittable", { run: run.id });
      }
      if (run.submitted_at !== undefined || submitting.has(run.id)) {
        throw new ApiError(409, "already_submitted", `run ${run.id} has already submitted`, {
          run: run.id,
          ...(run.submitted_at !== undefined ? { submitted_at: run.submitted_at } : {}),
        });
      }
      // Set before the first await, so two submissions at once can't both pass.
      submitting.add(run.id);
      try {
        const tickets = parseTickets(await readJson(request));
        const project = store.project(run.project);
        if (!project) throw notFound(`unknown project: ${run.project}`, { project: run.project });
        const problems = checkDraft(tickets, store.tickets(project.slug));
        if (problems.length > 0) throw invalidDraft(problems);
        checkPermissionSets(store, tickets);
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
    { runToken: true, chatToken: true },
  );

  router.get(
    "/v1/drafts/:id",
    ({ params, caller }) => {
      const draft = draftOr404(store, params.id);
      if (caller?.type === "run" && draft.project !== caller.run.project) {
        throw forbidden(
          `run ${caller.run.id} may only read drafts of its own project`,
          "run_token_refused",
          { run: caller.run.id },
        );
      }
      return json({ draft });
    },
    { chatToken: true },
  );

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
        let chosen = current.tickets;
        if (edited) {
          // The person's edit can drop a set the run asked for, not add one.
          const kept = withDraftPermissions(current.tickets, edited);
          if (!kept.ok) throw invalidDraft(kept.problems);
          chosen = kept.value;
        }
        const accepted = acceptedDraftTickets(chosen);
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
              // Asked by the run that drafted them; accepting grants none (§7.12).
              askedBy: `agent:${current.run}`,
            });
            if (!made.ok) throw invalidDraft(made.problems);
            return made.value;
          },
        };
      },
      "human",
    );
    cleanUp(context, draft);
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
    cleanUp(context, draft);
    return json({ id, deleted: true });
  });
}

function draftOr404(store: Store, id: string | undefined): Draft {
  const draft = id === undefined ? undefined : store.draft(id);
  if (!draft) throw notFound(`unknown draft: ${id}`, { draft: id });
  return draft;
}

/**
 * Keeps a proposal of a chat (§9.3) as a draft of its own: with a title, at
 * most {@link CHAT_MAX_DRAFTS} open ones per chat, a note in the chat, and
 * nothing changed on the run, which goes on. Its `prompt` and id come from
 * the agent's title, never from the chat's text, since it is committed.
 */
async function submitChatDraft(
  context: ApiContext,
  run: Run,
  body: unknown,
  at: Date,
): Promise<Draft> {
  const { store } = context;
  const parsed = ChatDraftSubmissionSchema.safeParse(body);
  if (!parsed.success) throw invalidDraft(issuesOf(parsed.error.issues));
  const { tickets } = parsed.data;
  const title = parsed.data.title.trim();
  const project = store.project(run.project);
  if (!project) throw notFound(`unknown project: ${run.project}`, { project: run.project });
  const problems = checkDraft(tickets, store.tickets(project.slug));
  if (problems.length > 0) throw invalidDraft(problems);
  checkPermissionSets(store, tickets);
  const open = store.drafts(project.slug).filter((d) => d.chat === run.chat);
  if (open.length >= CHAT_MAX_DRAFTS) {
    throw new ApiError(
      409,
      "too_many_drafts",
      `${open.length} drafts of this chat wait for the person already; one must be accepted or discarded first`,
      { drafts: open.map((d) => d.id) },
    );
  }
  const draft: Draft = {
    id: newChatDraftId(title, at, (id) => store.draft(id) !== undefined),
    project: project.slug,
    run: run.id,
    ...(run.chat !== undefined ? { chat: run.chat } : {}),
    prompt: `chat: ${title}`,
    created: at.toISOString(),
    tickets,
  };
  await store.createDraft(draft, `agent:${run.id}`);
  await context.chats?.drafted(run, { id: draft.id, title });
  return draft;
}

/**
 * Removes the planning run's worktree once its draft is accepted or
 * discarded (§9.1), in the background; a failure is only logged. A chat
 * goes on in its worktree, whatever becomes of its drafts (§9.3).
 */
function cleanUp(context: ApiContext, draft: Draft): void {
  if (draft.chat !== undefined) return;
  const run = context.store.run(draft.run);
  if (!run?.worktree || !context.runtime) return;
  removePlanWorktree(context.runtime, run.node, run.worktree).catch((error: unknown) =>
    console.error(`run ${run.id}: couldn't remove its worktree:`, error),
  );
}

/** The tickets of a submission (`{ tickets }`), or a 400 `invalid_draft`. */
function parseTickets(body: unknown): DraftTicket[] {
  const parsed = DraftSubmissionSchema.safeParse(body);
  if (!parsed.success) {
    throw invalidDraft(issuesOf(parsed.error.issues));
  }
  return parsed.data.tickets;
}

function issuesOf(issues: readonly { path: PropertyKey[]; message: string }[]): DraftProblem[] {
  return issues.map((issue) => ({
    ...(issue.path.length > 0 ? { field: issue.path.map(String).join(".") } : {}),
    message: issue.message,
  }));
}

/**
 * Refuses a draft asking for a set `config.toml` doesn't define (400
 * `unknown_permission_set`, §7.12): a planning run only asks for sets the
 * person defined, never `default` or `readonly`.
 */
function checkPermissionSets(store: Store, tickets: readonly DraftTicket[]): void {
  const defined = new Set(requestableSets(store.global));
  const unknown = draftPermissionSets(tickets).filter((set) => !defined.has(set));
  if (unknown.length === 0) return;
  const builtin = unknown.filter(isBuiltinPermissionSet);
  throw badRequest(
    "unknown_permission_set",
    `unknown permission set${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}: a draft can only ask for sets config.toml defines (spec §7.12)${
      builtin.length > 0
        ? `; ${builtin.join(", ")} ${builtin.length === 1 ? "is" : "are"} built in, and every run gets what it needs of them`
        : ""
    }`,
    { sets: unknown, defined: [...defined] },
  );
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
