/**
 * The schedules view (§3.1, §5.5, §10): a project's schedules, one line
 * each, and the schedule editor. The editor keeps the person's edits over
 * the version they are based on: a change made elsewhere to a field nobody
 * edits is followed, one to an edited field asks (Keep mine, Take theirs),
 * and every write names its version, so the engine refuses one based on an
 * old schedule (409 `schedule_conflict`, §13.3).
 */
import type { ScheduleView } from "../model/schedule.ts";
import type { State } from "../model/workflow.ts";
import {
  CHOICES,
  fieldValue,
  FIELD_NAMES as TICKET_FIELD_NAMES,
  type Field as TicketField,
} from "../ticket-dialog/ticket.ts";
import { codeOf, type FormProblems, formProblems, messageOf } from "./refusal.ts";

/** The schedule's own fields, then its template's, as the editor shows them. */
export const SCHEDULE_OWN_FIELDS = Object.freeze([
  "id",
  "cron",
  "timezone",
  "spawn_into",
  "enabled",
  "skip_if_open",
] as const);

export const TEMPLATE_FIELDS = Object.freeze([
  "title",
  "type",
  "parent",
  "labels",
  "depends_on",
  "priority",
  "risk",
  "agent",
  "not_before",
  "due",
  "permissions",
] as const);

type OwnField = (typeof SCHEDULE_OWN_FIELDS)[number];
type TemplateField = (typeof TEMPLATE_FIELDS)[number];
export type ScheduleField = OwnField | TemplateField | "body";
export type ScheduleEdits = Partial<Record<ScheduleField, string>>;

export const SCHEDULE_FIELD_NAMES: Readonly<Record<ScheduleField, string>> = Object.freeze({
  id: "Id",
  cron: "Cron",
  timezone: "Time zone",
  spawn_into: "Create in",
  enabled: "Enabled",
  skip_if_open: "Skip if open",
  title: TICKET_FIELD_NAMES.title,
  type: TICKET_FIELD_NAMES.type,
  parent: TICKET_FIELD_NAMES.parent,
  labels: TICKET_FIELD_NAMES.labels,
  depends_on: TICKET_FIELD_NAMES.depends_on,
  priority: TICKET_FIELD_NAMES.priority,
  risk: TICKET_FIELD_NAMES.risk,
  agent: TICKET_FIELD_NAMES.agent,
  not_before: TICKET_FIELD_NAMES.not_before,
  due: TICKET_FIELD_NAMES.due,
  permissions: TICKET_FIELD_NAMES.permissions,
  body: TICKET_FIELD_NAMES.body,
});

export const SCHEDULE_HINTS: Readonly<Partial<Record<ScheduleField, string>>> = Object.freeze({
  id: "weekly-deps; can't change later",
  cron: "0 6 * * 1",
  timezone: "the engine host's, such as Europe/Berlin",
  title: "Update dependencies ({{date}})",
  parent: "DASH-7",
  labels: "comma-separated",
  depends_on: "DASH-3 DASH-4",
  not_before: "YYYY-MM-DD",
  due: "YYYY-MM-DD",
});

/**
 * What the views hold, in place of an id, for a schedule that isn't there
 * yet. No id can be it: ids start with a letter or digit.
 */
export const NEW_SCHEDULE = "~new";

export function schedulesPath(project: string): string {
  return `/v1/projects/${encodeURIComponent(project)}/schedules`;
}

/** A schedule's path, for a write based on `version`. */
export function schedulePath(project: string, schedule: { id: string; version: string }): string {
  const { id, version } = schedule;
  return `${schedulesPath(project)}/${encodeURIComponent(id)}?version=${encodeURIComponent(version)}`;
}

// ── The list ─────────────────────────────────────────────────────────────────

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** When the schedule runs next, in local time: `⏲ Mon 2026-12-07 06:00`. */
export function nextRunText(schedule: Pick<ScheduleView, "enabled" | "next_run">): string {
  if (schedule.enabled === false) return "disabled";
  if (schedule.next_run === null) return "never runs";
  const at = new Date(schedule.next_run);
  const pad = (n: number) => String(n).padStart(2, "0");
  const day = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  return `⏲ ${WEEKDAYS[at.getDay()]} ${day} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

export interface ScheduleLine {
  id: string;
  title: string;
  /** `0 6 * * 1 · Europe/Berlin`. */
  when: string;
  next: string;
  enabled: boolean;
}

export function scheduleLine(schedule: ScheduleView): ScheduleLine {
  return {
    id: schedule.id,
    title: schedule.template.title,
    when: `${schedule.cron} · ${schedule.timezone ?? "the host's time zone"}`,
    next: nextRunText(schedule),
    enabled: schedule.enabled !== false,
  };
}

// ── The editor ───────────────────────────────────────────────────────────────

export interface ScheduleForm {
  /** The schedule the edits are based on; `null` for a new one. */
  base: ScheduleView | null;
  /** The schedule as last read, when it changed under an edited field. */
  newer: ScheduleView | null;
  edits: ScheduleEdits;
}

export function scheduleForm(base: ScheduleView | null): ScheduleForm {
  return { base, newer: null, edits: {} };
}

/** What the fields of a new schedule start with. */
function startText(field: ScheduleField, states: readonly State[]): string {
  switch (field) {
    case "enabled":
    case "skip_if_open":
      return "true";
    case "type":
      return "task";
    case "priority":
      return "3";
    case "spawn_into":
      return firstTodo(states);
    default:
      return "";
  }
}

/** The state a schedule's tickets start in unless another is chosen, as for a new ticket (§13.3). */
function firstTodo(states: readonly State[]): string {
  const todo = states.filter((state) => state.category === "todo");
  const quiet = todo.find((s) => !(s.on_enter ?? []).some((e) => e.effect === "notify"));
  return (quiet ?? todo[0])?.id ?? "";
}

/** A field of a schedule as text; lists joined with `, `. */
function savedText(schedule: ScheduleView, field: ScheduleField): string {
  if (field === "body") return schedule.body;
  if (field === "enabled" || field === "skip_if_open") return String(schedule[field] ?? true);
  const own = (SCHEDULE_OWN_FIELDS as readonly string[]).includes(field);
  const value = own ? schedule[field as OwnField] : schedule.template[field as TemplateField];
  if (Array.isArray(value)) return value.join(", ");
  if (value === undefined || value === null) return field === "priority" ? "3" : "";
  return String(value);
}

/** What a field shows: the edit, else the schedule's value. */
export function scheduleText(
  form: ScheduleForm,
  field: ScheduleField,
  states: readonly State[] = [],
): string {
  return (
    form.edits[field] ??
    (form.base === null ? startText(field, states) : savedText(form.base, field))
  );
}

/** The value a field's text stands for; `null` clears it. */
function typedValue(field: ScheduleField, text: string): unknown {
  switch (field) {
    case "enabled":
    case "skip_if_open":
      return text === "true";
    case "id":
    case "cron":
    case "spawn_into":
      return text.trim();
    case "timezone":
      return text.trim() === "" ? null : text.trim();
    case "permissions": {
      const sets = listed(text);
      return sets.length === 0 ? null : sets;
    }
    default:
      return fieldValue(field as TicketField, text);
  }
}

function sameText(field: ScheduleField, a: string, b: string): boolean {
  return JSON.stringify(typedValue(field, a)) === JSON.stringify(typedValue(field, b));
}

/** The form after a field is edited; text that stands for the saved value is no edit. */
export function editSchedule(
  form: ScheduleForm,
  field: ScheduleField,
  text: string,
  states: readonly State[] = [],
): ScheduleForm {
  const edits = { ...form.edits };
  delete edits[field];
  const unedited = scheduleText({ ...form, edits }, field, states);
  if (!sameText(field, unedited, text)) edits[field] = text;
  return { ...form, edits };
}

export function scheduleDirty(form: ScheduleForm): boolean {
  return Object.keys(form.edits).length > 0;
}

/** An edited field that changed elsewhere since the edit began. */
export interface ScheduleConflict {
  field: ScheduleField;
  label: string;
  theirs: string;
  mine: string;
}

export function scheduleConflicts(form: ScheduleForm): ScheduleConflict[] {
  const { base, newer, edits } = form;
  if (base === null || newer === null) return [];
  return (Object.keys(edits) as ScheduleField[])
    .filter(
      (field) =>
        !sameText(field, savedText(base, field), savedText(newer, field)) &&
        !sameText(field, savedText(newer, field), edits[field] ?? ""),
    )
    .map((field) => ({
      field,
      label: SCHEDULE_FIELD_NAMES[field],
      theirs: savedText(newer, field),
      mine: edits[field] ?? "",
    }));
}

/** The form after the schedule was read again: on the new version, unless an edited field changed. */
export function followSchedule(form: ScheduleForm, read: ScheduleView): ScheduleForm {
  if (form.base === null) return form;
  const next = { ...form, newer: read };
  return scheduleConflicts(next).length > 0 ? next : rebased(read, form.edits);
}

/** The edits that still change `base`, on it. */
function rebased(base: ScheduleView, edits: ScheduleEdits): ScheduleForm {
  let form = scheduleForm(base);
  for (const [field, text] of Object.entries(edits)) {
    form = editSchedule(form, field as ScheduleField, text);
  }
  return form;
}

export function keepMySchedule(form: ScheduleForm): ScheduleForm {
  return form.newer === null ? form : rebased(form.newer, form.edits);
}

export function takeTheirSchedule(form: ScheduleForm): ScheduleForm {
  if (form.newer === null) return form;
  const edits = { ...form.edits };
  for (const { field } of scheduleConflicts(form)) delete edits[field];
  return rebased(form.newer, edits);
}

/**
 * The form after a save: on the schedule the engine answered with, keeping
 * what was typed while the save was under way.
 */
export function scheduleSaved(
  form: ScheduleForm,
  sent: ScheduleEdits,
  saved: ScheduleView,
): ScheduleForm {
  const edits = Object.fromEntries(
    Object.entries(form.edits).filter(([field, text]) => sent[field as ScheduleField] !== text),
  );
  return rebased(saved, edits);
}

/** The request Save makes: a new schedule whole, or the change to one. */
export function scheduleRequest(
  project: string,
  form: ScheduleForm,
  states: readonly State[] = [],
): { method: "POST" | "PATCH"; path: string; body: Record<string, unknown> } {
  const { base, edits } = form;
  const all: readonly ScheduleField[] = [...SCHEDULE_OWN_FIELDS, ...TEMPLATE_FIELDS, "body"];
  const template: Record<string, unknown> = {};
  const body: Record<string, unknown> = {};
  for (const field of all) {
    if (base !== null && !(field in edits)) continue;
    const value = typedValue(field, scheduleText(form, field, states));
    if (base === null && value === null) continue;
    if ((TEMPLATE_FIELDS as readonly string[]).includes(field)) template[field] = value;
    else body[field] = value;
  }
  if (Object.keys(template).length > 0) body.template = template;
  return base === null
    ? { method: "POST", path: schedulesPath(project), body }
    : { method: "PATCH", path: schedulePath(project, base), body };
}

/** Whether a refused write was based on an old version: read the schedule again. */
export function isScheduleConflict(error: unknown): boolean {
  return codeOf(error) === "schedule_conflict";
}

/** Why a schedule wasn't saved, by field. */
export function scheduleProblems(error: unknown): FormProblems {
  const only = (field: ScheduleField): FormProblems => ({
    message: `Not saved: ${SCHEDULE_FIELD_NAMES[field]} has a problem`,
    fields: new Map([[field, [messageOf(error)]]]),
  });
  if (codeOf(error) === "schedule_exists") return only("id");
  if (codeOf(error) === "unknown_permission_set") return only("permissions");
  return formProblems(error, "Not saved", (path) => {
    const parts = path.split(".");
    const [field = "", ...entry] = parts[0] === "template" ? parts.slice(1) : parts;
    if (!Object.hasOwn(SCHEDULE_FIELD_NAMES, field)) return null;
    const index = Number(entry[0]);
    return {
      field,
      label: SCHEDULE_FIELD_NAMES[field as ScheduleField],
      ...(Number.isInteger(index) && { entry: `entry ${index + 1}` }),
    };
  });
}

// ── The fields' controls ─────────────────────────────────────────────────────

/** The values a field is picked from, each with its label; `null` for one that is typed. */
export function scheduleChoices(
  field: ScheduleField,
  states: readonly State[],
): { value: string; label: string }[] | null {
  switch (field) {
    case "enabled":
    case "skip_if_open":
      return [
        { value: "true", label: "yes" },
        { value: "false", label: "no" },
      ];
    case "spawn_into":
      return states.map((state) => ({ value: state.id, label: state.name }));
    case "type":
    case "priority":
    case "risk":
    case "agent":
      return CHOICES[field].map((value) => ({
        value,
        label: value !== "" ? value : field === "agent" ? "workflow" : "unset",
      }));
    default:
      return null;
  }
}

/** The names in a comma-separated text. */
export function listed(text: string): string[] {
  return text
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
}

/** A comma-separated text with `name` put in, or taken out. */
export function toggleListed(text: string, name: string): string {
  const names = listed(text);
  return (names.includes(name) ? names.filter((n) => n !== name) : [...names, name]).join(", ");
}

/** What Delete asks first. */
export function deleteScheduleQuestion(id: string): string {
  return `Delete the schedule ${id}? The tickets it created stay.`;
}

export { withoutField } from "./refusal.ts";
