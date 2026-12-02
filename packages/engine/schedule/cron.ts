/**
 * Cron for schedules (§5.5, §10), with `croner`: five fields, or six with
 * seconds, in the schedule's time zone (the host's by default).
 */
import type { Schedule } from "@herdr-board/core";
import { Cron } from "croner";

/** The host's time zone, which schedules without `timezone` use (§10). */
export function hostTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** The time zone a schedule runs in. */
export function scheduleTimeZone(schedule: Pick<Schedule, "timezone">, host: string): string {
  return schedule.timezone ?? host;
}

const cache = new Map<string, Cron | string>();

/** The parsed cron, or why it can't be parsed. */
function compile(cron: string, timeZone: string): Cron | string {
  const id = `${timeZone}\n${cron}`;
  let compiled = cache.get(id);
  if (compiled === undefined) {
    try {
      compiled = new Cron(cron.trim(), { timezone: timeZone, mode: "5-or-6-parts" });
    } catch (error) {
      compiled = error instanceof Error ? error.message : String(error);
    }
    if (cache.size > 1_000) cache.clear();
    cache.set(id, compiled);
  }
  return compiled;
}

/** Why `cron` can't be used in `timeZone`, or `undefined` if it can. */
export function cronProblem(cron: string, timeZone: string): string | undefined {
  const compiled = compile(cron, timeZone);
  return typeof compiled === "string" ? `invalid cron expression: ${compiled}` : undefined;
}

/** The first cron time after `after`, or `null` if there is none (or the cron is invalid). */
export function nextCronTime(cron: string, timeZone: string, after: Date): Date | null {
  const compiled = compile(cron, timeZone);
  return typeof compiled === "string" ? null : compiled.nextRun(after);
}

/**
 * The latest cron time in `(after, until]`, or `null` if there is none: how a
 * schedule finds the runs it is due, however many there were (§10).
 */
export function latestCronTime(
  cron: string,
  timeZone: string,
  after: Date,
  until: Date,
): Date | null {
  const compiled = compile(cron, timeZone);
  if (typeof compiled === "string") return null;
  const first = compiled.nextRun(after);
  if (!first || first.getTime() > until.getTime()) return null;
  // `previousRuns` excludes its reference, so look from just after `until`.
  const latest = compiled.previousRuns(1, new Date(until.getTime() + 1))[0];
  return latest && latest.getTime() > after.getTime() ? latest : first;
}

/** `YYYY-MM-DD` of an instant in a time zone: `{{date}}` (§10). */
export function dateIn(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}
