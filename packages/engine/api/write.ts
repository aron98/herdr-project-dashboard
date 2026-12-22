/**
 * The write endpoints for the person (§13.3), with the human token: create
 * and change projects and tickets, move tickets (actor `human`, §6.2;
 * into a state with an `integrate` effect only once the branch has
 * integrated, §8.5),
 * replace a project's workflow (validated, §6.4), decide on a ticket in
 * human review (§8.4) and dismiss inbox items.
 * An implementation run's token creates discovered tickets (§9.2).
 *
 * Every write goes through the store's queue (§5.6) and is committed with the
 * author `human`; tickets a workflow change moves are committed as `system`,
 * and discovered tickets (or their comments) as the run.
 */
import {
  canTransition,
  checkDependsOn,
  DecisionRequestSchema,
  decisionMove,
  discoveredByRun,
  discoveryState,
  dismissInboxItem,
  findDuplicate,
  isValidParentType,
  latestReview,
  maxDiscoveredPerRun,
  type PermissionRequestEntry,
  type PermissionRequester,
  type Project,
  type ProjectConfig,
  ProjectConfigSchema,
  permissionRequests,
  projectPermissionProblems,
  type Run,
  requestableSets,
  type State,
  type SyncConfig,
  settingChanges,
  type Ticket,
  TicketSchema,
  type TicketType,
  WorkflowFileSchema,
  withDiscoveryComment,
} from "@herdr-board/core";
import {
  hasEffect,
  integrateOptions,
  integrateTicket,
  integrationPlan,
  moveTurn,
  raiseIntegrationFailed,
} from "../dispatch/integrate.ts";
import { ticketCapacity } from "../dispatch/placement.ts";
import { followIntegration } from "../forge/pull-requests.ts";
import { Topology } from "../nodes/topology.ts";
import {
  applySettingsPatch,
  checkConfirmed,
  checkEditable,
  mergePatch,
  newProblems,
  readSettingsRequest,
  rewrittenWarning,
  settingsVersion,
  undeclaredNodeWarnings,
  unifiedDiff,
  validSettings,
} from "../settings/patch.ts";
import type { Author } from "../store/commits.ts";
import {
  type Store,
  StoreConflictError,
  UnknownTicketError,
  type WriteProblem,
} from "../store/store.ts";
import { checkRelink } from "../sync/service.ts";
import { inboxItems, prunedInbox, pruneStoredInbox } from "../views/inbox.ts";
import { ticketDetail, transitionContext } from "../views/tickets.ts";
import { ApiError, badRequest, forbidden, json, notFound, readJson } from "./errors.ts";
import { findTicketOr404, settings, workflowView } from "./read.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";
import { projectSettingsView } from "./settings.ts";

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
  "permissions",
] as const;

export { mergePatch };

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
    const write = readSettingsRequest(await readObject(request), true);
    const { slug: given, ...patch } = write.patch;
    if (given !== undefined && given !== slug) {
      throw new ApiError(
        400,
        "not_editable",
        "a project's slug is its folder's name and can't change (spec §12.5)",
        { setting: "slug" },
      );
    }
    const change = (current: ProjectConfig, text: string): ProjectConfig => {
      const version = settingsVersion(text);
      if (write.version !== undefined && write.version !== version) {
        throw new StoreConflictError(
          "settings_conflict",
          "project.toml changed since it was read; read it again and send the edits on the new version",
          { version, settings: current },
        );
      }
      const patched = applySettingsPatch("project", current, patch);
      checkEditable("project", current, patched);
      checkRelink(current, patched as ProjectConfig);
      const valid = validSettings(ProjectConfigSchema, patched);
      checkConfirmed("project", current, valid, write.confirm, store.global?.agents);
      return valid;
    };
    // Adding [sync] links as `board sync link` does (§12.5): its checks first,
    // refused with the same errors, and `people` filled in as it fills them.
    // A dry run (a view's preview) checks the settings only, without GitHub.
    const linkChecks = context.sync !== undefined && !write.dryRun;
    let linking: SyncConfig | undefined;
    if (context.sync && linkChecks) {
      let adds: SyncConfig | undefined;
      await store.writeProjectSettings(
        slug,
        (current, text) => {
          const valid = change(current, text);
          if (!current.sync && valid.sync) adds = valid.sync;
          return valid;
        },
        "human",
        { dryRun: true },
      );
      if (adds) linking = await context.sync.checkSettingsLink(slug, adds);
    }
    let next: ProjectConfig | undefined;
    const result = await store.writeProjectSettings(
      slug,
      (current, text) => {
        let valid = change(current, text);
        if (linkChecks && !current.sync && valid.sync) {
          if (!linking || !sameSync(valid.sync, linking)) {
            throw new StoreConflictError(
              "settings_conflict",
              "project.toml changed while the link was checked; read it again and send the edits on the new version",
              { version: settingsVersion(text), settings: current },
            );
          }
          // Again here, where links of every project go one at a time (§14.1).
          context.sync?.checkRepoFree(slug, linking.repo as string);
          if (valid.sync.people === undefined) {
            valid = validSettings(ProjectConfigSchema, {
              ...valid,
              sync: { ...valid.sync, people: linking.people },
            });
          }
        }
        next = valid;
        return valid;
      },
      "human",
      { dryRun: write.dryRun },
    );
    const config = write.dryRun ? (next as ProjectConfig) : withoutSlug(result.project);
    // A dry run's version stays the file's: nothing was written.
    const view = projectSettingsView(
      context,
      slug,
      config,
      write.dryRun ? result.before : result.text,
    );
    const workflow = projectOr404(store, slug).workflow;
    const changes = settingChanges(
      "project",
      result.previous as Record<string, unknown>,
      config as Record<string, unknown>,
    );
    return json({
      ...view,
      changes,
      checking: [],
      warnings: [
        ...undeclaredNodeWarnings(store.global, patch, config),
        // Only what this write introduces, as for the global settings (§12.5).
        ...newProblems(
          projectPermissionProblems(
            slug,
            { ...(result.previous as ProjectConfig), workflow },
            store.global,
          ).warnings,
          projectPermissionProblems(slug, { ...config, workflow }, store.global).warnings,
        ),
        ...(result.rewritten ? [rewrittenWarning("project.toml")] : []),
      ],
      ...(write.dryRun ? { diff: unifiedDiff(result.before, result.text, "project.toml") } : {}),
    });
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
    const moved = await store.writeWorkflow(
      slug,
      parsed.data,
      "human",
      at,
      chosenMoves(body.moves),
    );
    // The moves raised notices; drop the ones that no longer hold (§11).
    if (moved.length > 0) await pruneStoredInbox(store, at);
    return json({
      ...workflowView(store, projectOr404(store, slug)),
      moved: moved.map(({ key, from, to }) => ({ ticket: key, from, to })),
    });
  });

  router.post(
    "/v1/projects/:slug/tickets",
    async ({ params, request, caller }) => {
      const project = projectOr404(store, params.slug);
      const body = await readObject(request);
      if (caller?.type === "run") {
        return discoveredTicket(store, project.slug, body, caller.run, now());
      }
      if ("discovered_from" in body) {
        throw invalid("invalid_ticket", "only an agent run creates discovered tickets", [
          { field: "discovered_from", message: "set by an agent run's token (§9.2)" },
        ]);
      }
      return createdTicket(store, project.slug, body, now());
    },
    { runToken: true },
  );

  router.patch("/v1/tickets/:key", async ({ params, request }) => {
    const project = ticketProjectOr404(store, params.key);
    const patch = await readObject(request);
    if ("status" in patch) {
      throw invalid("invalid_ticket", "change a ticket's state with its transition", [
        { field: "status", message: "use POST /v1/tickets/:key/transition" },
      ]);
    }
    const { add, remove } = setChanges(patch);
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
        if (add || remove) next.permissions = changedSets(current, add ?? [], remove ?? []);
        withRequests(store, next, current, "human");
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
    const key = params.key as string;
    /** The person's move from `current`, or a 409 saying why not. */
    const checked = (current: Ticket): Ticket => {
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
    };

    // A state with an `integrate` effect is entered once the branch has
    // integrated (§8.5); if it doesn't, the ticket stays where it is. The
    // merge and the move happen in the ticket's turn (§8.5).
    return moveTurn(project.slug, key, async () => {
      const p = projectOr404(store, project.slug);
      const before = store.ticket(p.slug, key);
      let integrated: string | undefined;
      let warned: { warnings?: WriteProblem[] } = {};
      if (before && hasEffect(p.workflow, to, "integrate") && integrationPlan(store, p, before)) {
        checked(before);
        warned = await integrateFirst(context, store, p, before, at, false);
        integrated = before.status;
      }
      const moved = await store.updateTicket(
        project.slug,
        key,
        (current) =>
          integrated === undefined
            ? checked(current)
            : afterIntegration(
                current,
                integrated,
                () => ({ ...current, status: to, updated: at.toISOString() }),
                checked,
              ),
        "human",
      );
      // Under merge and none a ticket passes through a state that
      // integrates at once; under pr it waits for its pull request (§6.4).
      const ticket =
        (await followIntegration(store, project.slug, key, at, context.runtime)) ?? moved;
      return json({ ...detail(store, project.slug, ticket), ...warned });
    });
  });

  router.post("/v1/tickets/:key/decision", async ({ params, request }) => {
    const project = ticketProjectOr404(store, params.key);
    const parsed = DecisionRequestSchema.safeParse(await readObject(request));
    if (!parsed.success) {
      throw invalid(
        "invalid_decision",
        "the decision is invalid",
        parsed.error.issues.map((issue) => ({
          ...(issue.path.length > 0 ? { field: issue.path.map(String).join(".") } : {}),
          message: issue.message,
        })),
      );
    }
    const { decision: kind } = parsed.data;
    const comment = parsed.data.comment?.trim() ? parsed.data.comment : undefined;
    const at = now();
    const key = params.key as string;
    /** The ticket after the person's decision on `current`, or a 409 saying why not. */
    const decided = (current: Ticket): Ticket => {
      const p = projectOr404(store, project.slug);
      const category = p.workflow.states.find((s) => s.id === current.status)?.category;
      if (category !== "review") {
        throw new ApiError(
          409,
          "not_in_review",
          `${current.key} isn't waiting for a review (it is in ${current.status})`,
          { ticket: current.key, status: current.status },
        );
      }
      const capacity =
        context.capacity?.(p, current) ??
        ticketCapacity(
          store,
          context.nodes?.topology ?? Topology.fromConfig(store.global),
          p,
          current,
        );
      const move = decisionMove(current, kind, transitionContext(store, p, current, capacity, at));
      if (!move.allowed) {
        throw new ApiError(
          409,
          "transition_rejected",
          `${current.key} can't move from ${current.status} for "${kind}": ${move.reasons
            .map((r) => r.message)
            .join("; ")}`,
          { ticket: current.key, from: current.status, decision: kind, reasons: move.reasons },
        );
      }
      return { ...current, status: move.to, updated: at.toISOString() };
    };

    // Approve into a state with an `integrate` effect integrates the branch
    // first (§8.5); if it doesn't, the ticket stays and nothing is decided.
    // The merge and the decision happen in the ticket's turn (§8.5).
    return moveTurn(project.slug, key, async () => {
      const p = projectOr404(store, project.slug);
      const before = store.ticket(p.slug, key);
      let integrated: { from: string; to: string } | undefined;
      let warned: { warnings?: WriteProblem[] } = {};
      if (before) {
        const to = decided(before).status;
        if (hasEffect(p.workflow, to, "integrate") && integrationPlan(store, p, before)) {
          warned = await integrateFirst(context, store, p, before, at, kind === "approve");
          integrated = { from: before.status, to };
        }
      }
      const round = latestReview(store.reviews(project.slug), key)?.round ?? null;
      // The rework run after "changes" (§8.4) starts from the decision, which
      // is stored with the move.
      const { ticket, decision } = await store.decideTicket(
        project.slug,
        key,
        (current) =>
          integrated === undefined
            ? decided(current)
            : afterIntegration(
                current,
                integrated.from,
                () => ({ ...current, status: integrated.to, updated: at.toISOString() }),
                decided,
              ),
        (number, current, next) => ({
          ticket: current.key,
          number,
          decision: kind,
          ...(comment !== undefined ? { comment } : {}),
          round,
          from: current.status,
          to: next.status,
          at: at.toISOString(),
        }),
        "human",
      );
      const after =
        (await followIntegration(store, project.slug, key, at, context.runtime)) ?? ticket;
      return json({ ...detail(store, project.slug, after), decision, ...warned });
    });
  });

  router.post("/v1/inbox/:id/dismiss", async ({ params }) => {
    const id = params.id as string;
    const at = now();
    let dismissedAt = at.toISOString();
    // The engine's update items keep their dismissals with them (§4.6).
    const updater = context.updater;
    if (updater?.has(id)) {
      const dismissed = await updater.dismiss(id, at);
      if (dismissed === undefined) throw notFound(`no open inbox item ${id}`, { id });
      return json({ id, dismissed_at: dismissed });
    }
    // The dismissal and the pruning it allows are one write, so open views
    // get one `inbox` change (§13.1).
    await store.updateInbox(async (current) => {
      const already = current.dismissed.find((d) => d.id === id);
      if (already) {
        dismissedAt = already.at;
        return undefined;
      }
      const result = dismissInboxItem(inboxItems(store, at), current.dismissed, id, at);
      if (!result.ok) {
        if (result.code === "not_found") throw notFound(result.reason, { id });
        throw new ApiError(409, "not_dismissible", result.reason, { id });
      }
      return prunedInbox(store, { ...current, dismissed: result.dismissed }, at);
    });
    return json({ id, dismissed_at: dismissedAt });
  });
}

/**
 * Integrates `before`'s branch ahead of the person's move or decision into
 * a state with an `integrate` effect (§8.5). Throws a 503 `unavailable`
 * without a node runtime, and a 409 `integration_failed` (raising the inbox
 * item) when the branch doesn't integrate. Resolves with what the answer
 * says besides the ticket: the integration's warning, if any (`push_base`).
 */
async function integrateFirst(
  context: ApiContext,
  store: Store,
  project: Project,
  before: Ticket,
  at: Date,
  approval: boolean,
): Promise<{ warnings?: WriteProblem[] }> {
  const options = integrateOptions(store, context.runtime, context.nodes?.topology, context.github);
  if (!options) {
    throw new ApiError(
      503,
      "unavailable",
      "the engine has no node runtime to integrate the branch",
    );
  }
  const outcome = await integrateTicket(options, store, project, before, { approval, now: at });
  if (outcome.ok) {
    return outcome.warning === undefined ? {} : { warnings: [{ message: outcome.warning }] };
  }
  const key = before.key;
  const stays = store.ticket(project.slug, key)?.status ?? before.status;
  await raiseIntegrationFailed(store, project.slug, key, stays, outcome.reason, at);
  throw new ApiError(409, "integration_failed", `${key} stays in ${stays}: ${outcome.reason}`, {
    ticket: key,
    status: stays,
    reason: outcome.reason,
  });
}

/**
 * The person's move once the branch has integrated (§8.5): the move was
 * checked before the merge, and the merge can't be taken back, so it
 * follows (`move`) as long as the ticket is still in the state it was moved
 * from (`from`), even if an edit changed a guard meanwhile. A ticket that
 * left that state meanwhile (a hand edit, a workflow change) is checked
 * again from where it is (`check`); a refusal says the branch was
 * integrated.
 */
function afterIntegration(
  current: Ticket,
  from: string,
  move: () => Ticket,
  check: (current: Ticket) => Ticket,
): Ticket {
  if (current.status === from) return move();
  try {
    return check(current);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    throw new ApiError(
      error.status,
      error.code,
      `${current.key}'s branch was integrated, but the ticket moved from ${from} to ${current.status} meanwhile: ${error.message}`,
      error.details,
    );
  }
}

/** A ticket the person creates (§13.3), in the state they name or the default one. */
async function createdTicket(
  store: Store,
  slug: string,
  body: Record<string, unknown>,
  at: Date,
): Promise<Response> {
  const created = at.toISOString();
  const ticket = await store.createTicket(
    slug,
    (key) => {
      const current = projectOr404(store, slug);
      const status = createStatus(current, body.status);
      const draft = { ...newFields(body, ["status"]), key, status, created, updated: created };
      withRequests(store, draft, undefined, "human");
      return checkTicket(store, current, draft, undefined);
    },
    "human",
  );
  return json(detail(store, slug, ticket), 201);
}

/** Thrown inside the store's queue when a discovered ticket is a probable duplicate. */
class DuplicateFound {
  constructor(readonly key: string) {}
}

/** Thrown inside the store's queue when the duplicate found is no longer one. */
class DuplicateGone {}

/** How often a discovered ticket is checked before the request gives up (503). */
const MAX_DUPLICATE_ATTEMPTS = 10;

/**
 * A ticket an implementation run discovered (§9.2): `discovered_from` must
 * name the run's ticket, and it starts in the triage state whatever `status`
 * says. A probable duplicate of an open ticket (same normalised title) is
 * added to that ticket as a comment instead, and answers `200` with that
 * ticket and `duplicate: true`. A run that has already discovered
 * `max_discovered_per_run` tickets is refused with a 409
 * `discovery_limit_reached`. The checks run in the store's queue with the
 * write, so two requests at once can't both pass them; the duplicate check
 * runs again with the comment's write, and a ticket that stopped being a
 * duplicate in between (closed, renamed, deleted) sends the request round
 * again.
 */
async function discoveredTicket(
  store: Store,
  slug: string,
  body: Record<string, unknown>,
  caller: Run,
  at: Date,
): Promise<Response> {
  if (caller.kind !== "implement") {
    throw forbidden(`a ${caller.kind} run can't create tickets`, "run_token_refused", {
      run: caller.id,
    });
  }
  const from = body.discovered_from;
  if (from === undefined || from === null) {
    throw invalid("invalid_ticket", "a run creates discovered tickets only", [
      { field: "discovered_from", message: `required: the run's ticket, ${caller.ticket}` },
    ]);
  }
  if (from !== caller.ticket) {
    throw forbidden(
      `run ${caller.id} discovers tickets only from its own ticket, ${caller.ticket}`,
      "run_token_refused",
      { run: caller.id },
    );
  }
  // An implementation run always has a ticket (§5.3), and `from` names it.
  const fromKey = caller.ticket as string;
  const author: Author = `agent:${caller.id}`;
  const created = at.toISOString();
  const title = typeof body.title === "string" ? body.title : "";
  const text = typeof body.body === "string" ? body.body : "";
  // The comment is a second write: if the ticket it duplicates is closed,
  // renamed or deleted in between, the request is checked again from the
  // start. Each round follows another write to that ticket, so this ends.
  for (let attempt = 1; ; attempt++) {
    if (attempt > MAX_DUPLICATE_ATTEMPTS) {
      throw new ApiError(
        503,
        "unavailable",
        "the probable duplicate kept changing while the ticket was checked; try again",
      );
    }
    let duplicateOf: string;
    try {
      const ticket = await store.createTicket(
        slug,
        (key) => {
          const current = projectOr404(store, slug);
          const run = store.run(caller.id) ?? caller;
          const status = discoveryState(current.workflow);
          if (status === undefined) {
            throw new Error(`project ${slug}'s workflow has no todo state`);
          }
          const draft = {
            ...newFields(body, ["status", "discovered_from"]),
            key,
            status,
            discovered_from: fromKey,
            created,
            updated: created,
          };
          // The only tickets whose sets a run token sets (§5.2): asked by the run.
          withRequests(store, draft, undefined, author);
          const ticket = checkTicket(store, current, draft, undefined);
          const tickets = store.tickets(slug);
          const duplicate = findDuplicate(tickets, current.workflow, ticket.title);
          if (duplicate) throw new DuplicateFound(duplicate.key);
          const limit = maxDiscoveredPerRun(current, store.global);
          const count = discoveredByRun(tickets, run);
          if (count >= limit) {
            throw new ApiError(
              409,
              "discovery_limit_reached",
              `run ${run.id} has discovered ${count} tickets, its limit (max_discovered_per_run = ${limit})`,
              { run: run.id, limit },
            );
          }
          return ticket;
        },
        author,
      );
      return json({ ...detail(store, slug, ticket), duplicate: false }, 201);
    } catch (error) {
      if (!(error instanceof DuplicateFound)) throw error;
      duplicateOf = error.key;
    }
    try {
      const ticket = await store.updateTicket(
        slug,
        duplicateOf,
        (current) => {
          const p = projectOr404(store, slug);
          const still = findDuplicate(store.tickets(slug), p.workflow, title);
          if (still?.key !== current.key) throw new DuplicateGone();
          return {
            ...current,
            body: withDiscoveryComment(current.body, {
              at: created,
              run: caller.id,
              from: fromKey,
              title,
              body: text,
            }),
            updated: created,
          };
        },
        author,
      );
      return json({ ...detail(store, slug, ticket), duplicate: true });
    } catch (error) {
      if (!(error instanceof DuplicateGone || error instanceof UnknownTicketError)) throw error;
    }
  }
}

/**
 * Puts the `permissions` of a write into `ticket` (§5.2, §7.12): the sets
 * it names, each a name or `{ set, reason }`. A set the ticket already asks
 * for keeps who asked; a new one is asked by `by`, and must be one the
 * config defines (400 `unknown_permission_set`). An empty list removes the
 * field. A request never names another asker than these.
 */
function withRequests(
  store: Store,
  ticket: Record<string, unknown>,
  previous: Ticket | undefined,
  by: PermissionRequester,
): void {
  const value = ticket.permissions;
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    throw invalid("invalid_ticket", "the ticket is invalid", [
      { field: "permissions", message: "a list of permission set names" },
    ]);
  }
  const before = new Map(permissionRequests(previous ?? {}).map((r) => [r.set, r]));
  const defined = new Set(requestableSets(store.global));
  const unknown: string[] = [];
  const entries: PermissionRequestEntry[] = [];
  for (const [i, item] of value.entries()) {
    const given =
      typeof item === "string"
        ? { set: item }
        : typeof item === "object" && item !== null && !Array.isArray(item)
          ? (item as Record<string, unknown>)
          : undefined;
    const extra = given && Object.keys(given).filter((k) => !["set", "reason", "by"].includes(k));
    if (!given || typeof given.set !== "string" || (extra && extra.length > 0)) {
      throw invalid("invalid_ticket", "the ticket is invalid", [
        { field: `permissions.${i}`, message: "a set's name, or { set, reason }" },
      ]);
    }
    const kept = before.get(given.set);
    if (given.by !== undefined && given.by !== (kept?.by ?? by)) {
      throw invalid("invalid_ticket", "the ticket is invalid", [
        {
          field: `permissions.${i}.by`,
          message: "who asked is set by the engine: the caller, or whoever asked already",
        },
      ]);
    }
    if (kept) {
      entries.push(previousEntry(previous, given.set));
      continue;
    }
    if (!defined.has(given.set)) unknown.push(given.set);
    const reason = typeof given.reason === "string" ? given.reason : undefined;
    if (given.reason !== undefined && reason === undefined) {
      throw invalid("invalid_ticket", "the ticket is invalid", [
        { field: `permissions.${i}.reason`, message: "a reason is text" },
      ]);
    }
    entries.push({ set: given.set, by, ...(reason !== undefined ? { reason } : {}) });
  }
  if (unknown.length > 0) {
    throw badRequest(
      "unknown_permission_set",
      `unknown permission set${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}: an agent or a ticket can only ask for sets config.toml defines (spec §7.12)`,
      { sets: unknown, defined: [...defined] },
    );
  }
  if (entries.length === 0) delete ticket.permissions;
  else ticket.permissions = entries;
}

/**
 * `permissions_add` and `permissions_remove` of a ticket's PATCH (§13.3),
 * taken out of `patch`: sets to ask for and to drop, applied to the ticket
 * as it is when the write is made, so a request made meanwhile stays. Not
 * with `permissions`.
 */
function setChanges(patch: Record<string, unknown>): {
  add?: unknown[];
  remove?: string[];
} {
  const { permissions_add: add, permissions_remove: remove } = patch;
  delete patch.permissions_add;
  delete patch.permissions_remove;
  if (add === undefined && remove === undefined) return {};
  const problems: WriteProblem[] = [];
  if ("permissions" in patch) {
    problems.push({
      field: "permissions",
      message: "either the whole list, or permissions_add and permissions_remove",
    });
  }
  if (add !== undefined && !Array.isArray(add)) {
    problems.push({
      field: "permissions_add",
      message: "a list of sets, each a name or { set, reason }",
    });
  }
  if (
    remove !== undefined &&
    !(Array.isArray(remove) && remove.every((r) => typeof r === "string"))
  ) {
    problems.push({ field: "permissions_remove", message: "a list of permission set names" });
  }
  if (problems.length > 0) throw invalid("invalid_ticket", "the ticket is invalid", problems);
  return {
    ...(add !== undefined ? { add: add as unknown[] } : {}),
    ...(remove !== undefined ? { remove: remove as string[] } : {}),
  };
}

/**
 * The ticket's `permissions` with `add` asked for and `remove` dropped, as a
 * list {@link withRequests} takes: a set already asked for keeps who asked.
 */
function changedSets(
  current: Ticket,
  add: readonly unknown[],
  remove: readonly string[],
): unknown[] {
  const setOf = (item: unknown) =>
    typeof item === "string"
      ? item
      : typeof item === "object" && item !== null && "set" in item
        ? (item as { set: unknown }).set
        : undefined;
  const both = add.map(setOf).filter((set) => typeof set === "string" && remove.includes(set));
  if (both.length > 0) {
    throw invalid("invalid_ticket", "the ticket is invalid", [
      { field: "permissions_remove", message: `${both.join(", ")} is both asked for and dropped` },
    ]);
  }
  const asked = permissionRequests(current).map((r) => r.set);
  const missing = remove.filter((set) => !asked.includes(set));
  if (missing.length > 0) {
    throw invalid("invalid_ticket", "the ticket is invalid", [
      {
        field: "permissions_remove",
        message: `${current.key} doesn't ask for ${missing.join(", ")}`,
      },
    ]);
  }
  return [
    ...asked.filter((set) => !remove.includes(set)),
    ...add.filter((item) => !asked.includes(setOf(item) as string)),
  ];
}

/** The ticket's own entry for `set`, as written in its file. */
function previousEntry(previous: Ticket | undefined, set: string): PermissionRequestEntry {
  const entry = (previous?.permissions ?? []).find(
    (e) => (typeof e === "string" ? e : e.set) === set,
  );
  return entry ?? { set, by: "human" };
}

/** The fields of a new ticket's request: editable ones and `also`; `null` leaves one out. */
function newFields(
  body: Record<string, unknown>,
  also: readonly string[],
): Record<string, unknown> {
  const fields = Object.fromEntries(
    Object.entries(ticketFields(body, also)).filter(([, v]) => v !== null),
  );
  return { ...fields, body: fields.body ?? "" };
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

function withoutSlug(project: Project): ProjectConfig {
  const { slug: _, workflow: __, ...config } = project;
  return config;
}

function projectOr404(store: Store, slug: string | undefined): Project {
  const p = slug === undefined ? undefined : store.project(slug);
  if (!p) throw notFound(`unknown project: ${slug}`, { project: slug });
  return p;
}

function detail(store: Store, slug: string, ticket: Ticket) {
  return ticketDetail(store, projectOr404(store, slug), ticket);
}

/**
 * The `moves` of a workflow `PUT` (§13.3): deleted state id → the state its
 * tickets go to, as the workflow editor chose them (§3.1). Optional; when
 * given, every state taken away that tickets are in must be in it.
 */
function chosenMoves(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  const entries = typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : null;
  if (entries === null || entries.some(([, to]) => typeof to !== "string")) {
    throw invalid("invalid_workflow", "the ticket moves are invalid", [
      { field: "moves", message: "moves maps a deleted state's id to the id of a state" },
    ]);
  }
  return Object.fromEntries(entries) as Record<string, string>;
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
export function createStatus(project: Project, status: unknown): string {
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

/** Whether a `[sync]` is the one checked (§12.5), but for the `repo` and `people` it filled in. */
function sameSync(sync: SyncConfig, checked: SyncConfig): boolean {
  const given = sync as Record<string, unknown>;
  const known = checked as Record<string, unknown>;
  return [...new Set([...Object.keys(given), ...Object.keys(known)])].every(
    (k) =>
      ((k === "repo" || k === "people") && given[k] === undefined) ||
      JSON.stringify(given[k]) === JSON.stringify(known[k]),
  );
}
