/** Schedule files (§5.5): `schedules/<id>.md`. The body is the template ticket's body. */
import { type Schedule, ScheduleSchema } from "../model/index.ts";
import {
  type FieldOrder,
  type FileResult,
  parseFrontMatterFile,
  serialiseFrontMatterFile,
} from "./front-matter.ts";
import { TICKET_FIELD_ORDER } from "./ticket-file.ts";

/** The order of a schedule's front matter, as in §5.5. Unknown fields follow. */
export const SCHEDULE_FRONT_MATTER_ORDER: FieldOrder = {
  fields: ["id", "cron", "timezone", "spawn_into", "enabled", "skip_if_open", "template"],
  nested: { template: { fields: [...TICKET_FIELD_ORDER, "external"] } },
};

/** Parses and validates a schedule file. */
export function parseSchedule(text: string): FileResult<Schedule> {
  return parseFrontMatterFile(text, ScheduleSchema);
}

/** Writes a schedule file; `previous` works as for `serialiseTicket`. */
export function serialiseSchedule(schedule: Schedule, previous?: string): string {
  const { body, ...fields } = schedule;
  return serialiseFrontMatterFile(fields, body, SCHEDULE_FRONT_MATTER_ORDER, previous);
}
