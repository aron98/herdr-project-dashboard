/** Schedule files (§5.5, §10): `schedules/<id>.md`. */
import { z } from "zod";
import { DateTimeSchema, IdSchema, uniqueItems } from "./common.ts";
import { PermissionSetNameSchema } from "./permissions.ts";
import { checkTicketFields, ticketFieldShape } from "./ticket.ts";

/** Ticket fields a template can't set: the engine assigns them when it creates the ticket. */
export const TEMPLATE_FORBIDDEN_FIELDS = [
  "key",
  "status",
  "created",
  "updated",
  "schedule",
  "discovered_from",
] as const;

/** The ticket template: a ticket's fields without `key` or `status` (§5.5). */
export const ScheduleTemplateSchema = z
  .looseObject({
    ...ticketFieldShape,
    /** The permission sets its tickets ask for, asked by `schedule:<id>` (§7.12). */
    permissions: z
      .array(PermissionSetNameSchema)
      .superRefine((sets, ctx) => uniqueItems(sets, ctx))
      .optional(),
  })
  .superRefine((template, ctx) => {
    checkTicketFields(template, ctx);
    for (const field of TEMPLATE_FORBIDDEN_FIELDS) {
      if (field in template) {
        ctx.addIssue({ code: "custom", message: `a template can't set ${field}`, path: [field] });
      }
    }
  });
export type ScheduleTemplate = z.infer<typeof ScheduleTemplateSchema>;

const CRON_FIELD = /^[0-9A-Za-z*/,?LW#-]+$/;

/** Five fields, or six with seconds; nicknames like `@daily`. Full parsing happens in the scheduler. */
export const CronSchema = z.string().refine(
  (raw) => {
    const cron = raw.trim();
    if (/^@(yearly|annually|monthly|weekly|daily|hourly)$/.test(cron)) return true;
    const fields = cron.split(/\s+/);
    return (fields.length === 5 || fields.length === 6) && fields.every((f) => CRON_FIELD.test(f));
  },
  { message: "must be a cron expression with 5 or 6 fields" },
);

export const TimeZoneSchema = z.string().refine(
  (tz) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  },
  { message: "must be an IANA time zone, like Europe/Berlin" },
);

export const DEFAULT_SKIP_IF_OPEN = true;
/** A schedule without `enabled` runs (§5.5). */
export const DEFAULT_SCHEDULE_ENABLED = true;

const scheduleFrontMatterObject = z.looseObject({
  id: IdSchema,
  cron: CronSchema,
  /** Default: the host's time zone. */
  timezone: TimeZoneSchema.optional(),
  /** The state new tickets are created in; must exist in the project's workflow. */
  spawn_into: IdSchema,
  enabled: z.boolean().optional(),
  skip_if_open: z.boolean().optional(),
  template: ScheduleTemplateSchema,
});

export const ScheduleFrontMatterSchema = scheduleFrontMatterObject;
export type ScheduleFrontMatter = z.infer<typeof ScheduleFrontMatterSchema>;

/** A schedule: its front matter and the template ticket's body. */
export const ScheduleSchema = scheduleFrontMatterObject.extend({ body: z.string() });
export type Schedule = z.infer<typeof ScheduleSchema>;

/**
 * What the scheduler last did for a schedule (§10), in `runtime/schedules.json`:
 * the latest cron time it handled (ran, skipped, or passed while the schedule
 * was disabled), and the cron, time zone and `enabled` it was handled with.
 * When those change, the schedule starts again from the time of the change,
 * so an edit never counts as missed runs. `modified` is the schedule file's
 * modification time as last seen: a file changed or replaced while the
 * engine was stopped starts from the start, too (a record without it, from
 * an older engine, is kept).
 */
export const ScheduleRunSchema = z.strictObject({
  cron: z.string(),
  timezone: z.string(),
  enabled: z.boolean(),
  last_run: DateTimeSchema,
  modified: DateTimeSchema.optional(),
});
export type ScheduleRun = z.infer<typeof ScheduleRunSchema>;

/** `runtime/schedules.json`: {@link ScheduleRun}s by project slug and schedule id. */
export const ScheduleRunsFileSchema = z.record(IdSchema, z.record(IdSchema, ScheduleRunSchema));
export type ScheduleRunsFile = z.infer<typeof ScheduleRunsFileSchema>;

/**
 * A schedule as the API shows it (§13.3): the file's fields and body, and its
 * next cron time if it is enabled (`null` when disabled or it never runs).
 * `version` changes with the schedule: a change or deletion can name the one
 * it is based on.
 */
export type ScheduleView = Schedule & { next_run: string | null; version: string };
