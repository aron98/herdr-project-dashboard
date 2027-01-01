/**
 * The schedule endpoints (§5.5, §10, §13.3): list, read, create, change and
 * delete a project's schedules. Writes need the human token, go through the
 * store's queue and are committed with the author `human`.
 */
import {
  DEFAULT_SCHEDULE_ENABLED,
  type GlobalConfig,
  isBuiltinPermissionSet,
  type Project,
  requestableSets,
  type Schedule,
  ScheduleSchema,
  type ScheduleView,
  serialiseSchedule,
} from "@herdr-board/core";
import { cronProblem, hostTimeZone, nextCronTime, scheduleTimeZone } from "../schedule/cron.ts";
import { settingsVersion } from "../settings/patch.ts";
import { type Store, StoreConflictError, type WriteProblem } from "../store/store.ts";
import { badRequest, json, notFound, readJson } from "./errors.ts";
import type { Router } from "./router.ts";
import type { ApiContext } from "./server.ts";
import { mergePatch } from "./write.ts";

export function scheduleRoutes(router: Router, context: ApiContext): void {
  const { store } = context;
  const now = () => context.now?.() ?? new Date();
  const timeZone = () => context.scheduler?.timeZone ?? hostTimeZone();
  const view = (schedule: Schedule): ScheduleView => {
    const enabled = schedule.enabled ?? DEFAULT_SCHEDULE_ENABLED;
    const next =
      enabled && nextCronTime(schedule.cron, scheduleTimeZone(schedule, timeZone()), now());
    return {
      ...schedule,
      next_run: next ? next.toISOString() : null,
      version: scheduleVersion(schedule),
    };
  };
  /** Lets the scheduler see a change at once, so a new or edited schedule starts from now. */
  const settle = async () => {
    await context.scheduler?.tick();
  };

  router.get(
    "/v1/projects/:slug/schedules",
    ({ params }) => {
      const p = projectOr404(store, params.slug);
      const schedules = store.schedules(p.slug).sort((a, b) => (a.id < b.id ? -1 : 1));
      return json({ schedules: schedules.map(view) });
    },
    { chatToken: true },
  );

  router.get(
    "/v1/projects/:slug/schedules/:id",
    ({ params }) => {
      const p = projectOr404(store, params.slug);
      return json({ schedule: view(scheduleOr404(store, p, params.id)) });
    },
    { chatToken: true },
  );

  router.post("/v1/projects/:slug/schedules", async ({ params, request }) => {
    const p = projectOr404(store, params.slug);
    const body = await readObject(request);
    const candidate = { body: "", ...withoutNulls(body) };
    const schedule = checkSchedule(
      projectOr404(store, p.slug),
      candidate,
      timeZone(),
      store.global,
    );
    const created = await store.createSchedule(p.slug, schedule, "human");
    await settle();
    return json({ schedule: view(created) }, 201);
  });

  router.patch("/v1/projects/:slug/schedules/:id", async ({ params, request, url }) => {
    const p = projectOr404(store, params.slug);
    const id = params.id as string;
    const version = url.searchParams.get("version");
    const patch = await readObject(request);
    if ("id" in patch && patch.id !== id) {
      throw invalid("a schedule's id can't change", [
        { field: "id", message: "the id is the schedule's file name and can't change" },
      ]);
    }
    const updated = await store.updateSchedule(
      p.slug,
      id,
      (current) => {
        checkVersion(current, version);
        return checkSchedule(
          projectOr404(store, p.slug),
          mergePatch(current, patch),
          timeZone(),
          store.global,
          current,
        );
      },
      "human",
    );
    await settle();
    return json({ schedule: view(updated) });
  });

  router.delete("/v1/projects/:slug/schedules/:id", async ({ params, url }) => {
    const p = projectOr404(store, params.slug);
    const id = params.id as string;
    const version = url.searchParams.get("version");
    await store.deleteSchedule(p.slug, id, "human", (current) => checkVersion(current, version));
    await settle();
    return json({ id, deleted: true });
  });
}

/** A schedule's version: a hash of its file's fields and body, whatever the file's layout. */
function scheduleVersion(schedule: Schedule): string {
  return settingsVersion(serialiseSchedule(schedule)) as string;
}

/** Refuses a write based on another version than the schedule's; `null` when none was given. */
function checkVersion(current: Schedule, version: string | null): void {
  if (version === null || version === scheduleVersion(current)) return;
  throw new StoreConflictError(
    "schedule_conflict",
    `schedule ${current.id} changed since it was read; read it again first`,
    { schedule: current.id, version: scheduleVersion(current) },
  );
}

/**
 * Validates a new or changed schedule (§5.5): its fields and template, its
 * cron in its time zone, and that `spawn_into` is a state of the project's
 * workflow. The template's `permissions` are asked for by the schedule
 * (§7.12): a set it adds must be one `global` defines, never `default` or
 * `readonly` (400 `unknown_permission_set`); one it already asked for stays.
 */
export function checkSchedule(
  project: Project,
  candidate: unknown,
  hostZone: string,
  global: Pick<GlobalConfig, "permissions"> | undefined,
  previous?: Schedule,
): Schedule {
  const parsed = ScheduleSchema.safeParse(candidate);
  if (!parsed.success) {
    throw invalid(
      "the schedule is invalid",
      parsed.error.issues.map((issue) => ({
        ...(issue.path.length > 0 ? { field: issue.path.map(String).join(".") } : {}),
        message: issue.message,
      })),
    );
  }
  const schedule = parsed.data;
  const problems: WriteProblem[] = [];
  const cron = cronProblem(schedule.cron, scheduleTimeZone(schedule, hostZone));
  if (cron) problems.push({ field: "cron", message: cron });
  if (!project.workflow.states.some((s) => s.id === schedule.spawn_into)) {
    problems.push({
      field: "spawn_into",
      message: `must be a state of the project's workflow: ${project.workflow.states.map((s) => s.id).join(", ")}`,
    });
  }
  if (problems.length > 0) throw invalid("the schedule is invalid", problems);
  const before = new Set(previous?.template.permissions ?? []);
  const defined = new Set(requestableSets(global));
  const unknown = (schedule.template.permissions ?? []).filter(
    (set) => !before.has(set) && !defined.has(set),
  );
  if (unknown.length > 0) {
    const builtin = unknown.filter(isBuiltinPermissionSet);
    throw badRequest(
      "unknown_permission_set",
      `unknown permission set${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}: a schedule can only ask for sets config.toml defines (spec §7.12)${
        builtin.length > 0
          ? `; ${builtin.join(", ")} ${builtin.length === 1 ? "is" : "are"} built in, and every run gets what it needs of them`
          : ""
      }`,
      { sets: unknown, defined: [...defined] },
    );
  }
  return schedule;
}

function projectOr404(store: Store, slug: string | undefined): Project {
  const p = slug === undefined ? undefined : store.project(slug);
  if (!p) throw notFound(`unknown project: ${slug}`, { project: slug });
  return p;
}

function scheduleOr404(store: Store, project: Project, id: string | undefined): Schedule {
  const schedule =
    id === undefined ? undefined : store.schedules(project.slug).find((s) => s.id === id);
  if (!schedule) throw notFound(`unknown schedule: ${id}`, { project: project.slug, schedule: id });
  return schedule;
}

function invalid(message: string, problems: readonly WriteProblem[]) {
  return badRequest("invalid_schedule", message, { problems });
}

async function readObject(request: Request): Promise<Record<string, unknown>> {
  const body = await readJson(request);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw badRequest("invalid_request", "the request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

/** `null` leaves a field out of a new schedule, as it clears one in a change. */
function withoutNulls(body: Record<string, unknown>): Record<string, unknown> {
  return mergePatch({}, body) as Record<string, unknown>;
}
