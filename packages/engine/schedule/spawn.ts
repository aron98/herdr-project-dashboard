/**
 * The rules of a recurring run (§10), without I/O: which ticket of a
 * schedule is still open, and the ticket a run creates from the template.
 */
import type { Schedule, Ticket, Workflow } from "@herdr-board/core";

/** The placeholder a run fills in with its date (§5.5). */
export const DATE_PLACEHOLDER = "{{date}}";

/** `value` with every `{{date}}` in its strings replaced by `date`. */
export function fillDate<T>(value: T, date: string): T {
  if (typeof value === "string") return value.split(DATE_PLACEHOLDER).join(date) as T;
  if (Array.isArray(value)) return value.map((v) => fillDate(v, date)) as T;
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      Object.defineProperty(out, k, {
        value: fillDate(v, date),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out as T;
  }
  return value;
}

/**
 * The schedule's latest ticket that isn't done or cancelled, if any: what
 * `skip_if_open` looks at (§10). A ticket in a state the workflow doesn't
 * have counts as open (D38).
 */
export function openTicketOf(
  schedule: string,
  tickets: Iterable<Ticket>,
  workflow: Workflow,
): Ticket | undefined {
  const category = new Map(workflow.states.map((s) => [s.id, s.category]));
  let latest: Ticket | undefined;
  for (const ticket of tickets) {
    if (ticket.schedule !== schedule) continue;
    const c = category.get(ticket.status);
    if (c === "done" || c === "cancelled") continue;
    if (!latest) {
      latest = ticket;
      continue;
    }
    const a = Date.parse(ticket.created);
    const b = Date.parse(latest.created);
    if (a > b || (a === b && keySeq(ticket.key) > keySeq(latest.key))) latest = ticket;
  }
  return latest;
}

/**
 * The ticket a run creates (§10): the template's fields and body with
 * `{{date}}` filled in, in `spawn_into`, with `schedule` set. Not validated;
 * the caller checks it against the ticket schema.
 */
export function scheduledTicket(
  schedule: Schedule,
  key: string,
  date: string,
  now: Date,
): Record<string, unknown> {
  const at = now.toISOString();
  const { permissions, ...template } = schedule.template;
  return {
    ...fillDate(template, date),
    // The schedule asks for its template's sets (§7.12).
    ...(permissions && permissions.length > 0
      ? { permissions: permissions.map((set) => ({ set, by: `schedule:${schedule.id}` })) }
      : {}),
    key,
    status: schedule.spawn_into,
    schedule: schedule.id,
    body: fillDate(schedule.body, date),
    created: at,
    updated: at,
  };
}

function keySeq(key: string): number {
  return Number(key.slice(key.lastIndexOf("-") + 1));
}
