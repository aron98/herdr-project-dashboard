/**
 * `board schedule …` (§5.5, §10, §13.4): list, show, create, change, switch
 * on or off and delete a project's recurring schedules, through the schedule
 * endpoints (§13.3). The template takes the same fields as `board ticket`.
 */
import type { ScheduleView } from "@herdr-board/core";
import { type ParsedArgs, parseArgs, positionals, UsageError } from "../args.ts";
import { EngineClient } from "../client.ts";
import type { CliContext } from "../context.ts";
import {
  CLEARABLE,
  FIELD_FLAGS,
  print,
  setString,
  TICKET_FIELDS_USAGE,
  table,
  ticketFields,
  unknown,
} from "./board.ts";

export const SCHEDULE_USAGE = `Usage: board schedule list <project>
       board schedule show <project> <id>
       board schedule new <project> <id> --cron <expr> --spawn-into <state> --title <text>
                          [--timezone <zone>] [--enabled <true|false>]
                          [--skip-if-open <true|false>] [template fields]
       board schedule edit <project> <id> [schedule options] [template fields]
                          [--clear <field,…>]
       board schedule enable | disable <project> <id>
       board schedule delete <project> <id>

Schedule options:
  --cron <expr>   five fields, or six with seconds, e.g. "0 6 * * 1"
  --timezone <zone>   an IANA time zone; the engine's host's by default
  --spawn-into <state>   --enabled <true|false>   --skip-if-open <true|false>

Template fields ({{date}} is filled in with the run's date):
${TICKET_FIELDS_USAGE}

--clear takes timezone or a template field: ${CLEARABLE.join(", ")}.`;

const SCHEDULE_FLAGS = {
  cron: "string",
  timezone: "string",
  "spawn-into": "string",
  enabled: "string",
  "skip-if-open": "string",
} as const;

export async function scheduleCommand(
  argv: readonly string[],
  context: CliContext,
): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "list") return scheduleList(rest, context);
  if (sub === "show") return scheduleShow(rest, context);
  if (sub === "new") return scheduleNew(rest, context);
  if (sub === "edit") return scheduleEdit(rest, context);
  if (sub === "enable" || sub === "disable") return scheduleSwitch(rest, sub === "enable", context);
  if (sub === "delete") return scheduleDelete(rest, context);
  throw unknown("schedule", sub, SCHEDULE_USAGE);
}

function path(project: string, id?: string): string {
  const base = `/v1/projects/${encodeURIComponent(project)}/schedules`;
  return id === undefined ? base : `${base}/${encodeURIComponent(id)}`;
}

async function scheduleList(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, {});
  const [project] = positionals(args, ["the project"], SCHEDULE_USAGE) as [string];
  const client = await EngineClient.connect(context);
  const result = await client.get<{ schedules: ScheduleView[] }>(path(project));
  const rows = result.schedules.map((s) => [
    s.id,
    s.cron,
    s.timezone ?? "(host)",
    s.spawn_into,
    s.next_run ?? (s.enabled === false ? "disabled" : "never"),
    s.template.title,
  ]);
  print(
    context,
    result,
    rows.length === 0
      ? ["No schedules"]
      : table(["ID", "CRON", "TIMEZONE", "SPAWN INTO", "NEXT RUN", "TITLE"], rows),
  );
  return 0;
}

async function scheduleShow(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, {});
  const [project, id] = positionals(args, ["the project", "the schedule's id"], SCHEDULE_USAGE) as [
    string,
    string,
  ];
  const client = await EngineClient.connect(context);
  const result = await client.get<{ schedule: ScheduleView }>(path(project, id));
  print(context, result, showSchedule(result.schedule));
  return 0;
}

function showSchedule(s: ScheduleView): string[] {
  const t = s.template;
  const lines = [`${s.id}  ${t.title}`];
  const facts: [string, unknown][] = [
    ["cron", s.cron],
    ["timezone", s.timezone ?? "(the host's)"],
    ["spawn into", s.spawn_into],
    ["enabled", s.enabled ?? true],
    ["skip if open", s.skip_if_open ?? true],
    ["next run", s.next_run],
    ["type", t.type],
    ["priority", t.priority],
    ["risk", t.risk],
    ["agent", t.agent],
    ["parent", t.parent],
    ["depends on", t.depends_on?.join(", ")],
    ["labels", t.labels?.join(", ")],
    ["not before", t.not_before],
    ["due", t.due],
  ];
  for (const [name, value] of facts) {
    if (value !== undefined && value !== null && value !== "") lines.push(`${name}: ${value}`);
  }
  if (s.body.trim() !== "") lines.push("", s.body.replace(/\n+$/, ""));
  return lines;
}

async function scheduleNew(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { ...FIELD_FLAGS, ...SCHEDULE_FLAGS });
  const [project, id] = positionals(args, ["the project", "the schedule's id"], SCHEDULE_USAGE) as [
    string,
    string,
  ];
  const { body, ...template } = await ticketFields(args, context);
  for (const flag of ["cron", "spawn-into", "title"]) {
    const given = flag === "title" ? template.title : args.strings.get(flag);
    if (given === undefined) throw new UsageError(`--${flag} is required\n\n${SCHEDULE_USAGE}`);
  }
  template.type ??= "task";
  const schedule: Record<string, unknown> = { id, ...scheduleFields(args), template };
  if (body !== undefined) schedule.body = body;
  const client = await EngineClient.connect(context);
  const result = await client.post<{ schedule: ScheduleView }>(path(project), schedule);
  print(context, result, [`Created schedule ${result.schedule.id}${nextRun(result.schedule)}`]);
  return 0;
}

async function scheduleEdit(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { ...FIELD_FLAGS, ...SCHEDULE_FLAGS, clear: "list" });
  const [project, id] = positionals(args, ["the project", "the schedule's id"], SCHEDULE_USAGE) as [
    string,
    string,
  ];
  const { body, ...template } = await ticketFields(args, context);
  const patch: Record<string, unknown> = scheduleFields(args);
  for (const name of args.lists.get("clear") ?? []) {
    const field = name.replaceAll("-", "_");
    if (field === "timezone") {
      if ("timezone" in patch) throw new UsageError(`${name} is both set and cleared`);
      patch.timezone = null;
      continue;
    }
    if (!(CLEARABLE as readonly string[]).includes(field)) {
      throw new UsageError(`--clear takes timezone, ${CLEARABLE.join(", ")}; not ${name}`);
    }
    if (field in template) throw new UsageError(`${name} is both set and cleared`);
    template[field] = null;
  }
  if (Object.keys(template).length > 0) patch.template = template;
  if (body !== undefined) patch.body = body;
  if (Object.keys(patch).length === 0) {
    throw new UsageError(`nothing to change\n\n${SCHEDULE_USAGE}`);
  }
  const client = await EngineClient.connect(context);
  const result = await client.patch<{ schedule: ScheduleView }>(path(project, id), patch);
  print(context, result, [`Updated schedule ${result.schedule.id}${nextRun(result.schedule)}`]);
  return 0;
}

async function scheduleSwitch(
  argv: readonly string[],
  enabled: boolean,
  context: CliContext,
): Promise<number> {
  const args = parseArgs(argv, {});
  const [project, id] = positionals(args, ["the project", "the schedule's id"], SCHEDULE_USAGE) as [
    string,
    string,
  ];
  const client = await EngineClient.connect(context);
  const result = await client.patch<{ schedule: ScheduleView }>(path(project, id), { enabled });
  print(context, result, [
    `${enabled ? "Enabled" : "Disabled"} schedule ${result.schedule.id}${nextRun(result.schedule)}`,
  ]);
  return 0;
}

async function scheduleDelete(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, {});
  const [project, id] = positionals(args, ["the project", "the schedule's id"], SCHEDULE_USAGE) as [
    string,
    string,
  ];
  const client = await EngineClient.connect(context);
  const result = await client.call<{ id: string; deleted: boolean }>("DELETE", path(project, id));
  print(context, result, [`Deleted schedule ${result.id}; the tickets it created stay`]);
  return 0;
}

/** The schedule's own fields given on the command line. */
function scheduleFields(args: ParsedArgs): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  setString(fields, args, "cron", "cron");
  setString(fields, args, "timezone", "timezone");
  setString(fields, args, "spawn-into", "spawn_into");
  for (const [flag, field] of [
    ["enabled", "enabled"],
    ["skip-if-open", "skip_if_open"],
  ] as const) {
    const value = args.strings.get(flag);
    if (value === undefined) continue;
    if (value !== "true" && value !== "false") {
      throw new UsageError(`--${flag} takes true or false, not ${value}`);
    }
    fields[field] = value === "true";
  }
  return fields;
}

function nextRun(schedule: ScheduleView): string {
  if (schedule.next_run) return `; next run ${schedule.next_run}`;
  return schedule.enabled === false ? " (disabled)" : "";
}
