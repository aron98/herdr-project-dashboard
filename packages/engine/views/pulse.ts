/** `GET /v1/pulse` (§3.1 Level 0): one row per loaded project, in slug order. */
import {
  type InboxItem,
  type NextRunOf,
  type Pulse,
  pulseRow,
  type Schedule,
} from "@herdr-board/core";
import type { Store } from "../store/store.ts";

export function pulse(
  store: Store,
  items: readonly InboxItem[],
  nextRunOf: NextRunOf<Schedule>,
  now: Date,
): Pulse {
  const runs = store.runs();
  const rows = store.projects().map((project) =>
    pulseRow({
      project: project.slug,
      workflow: project.workflow,
      tickets: store.tickets(project.slug),
      runs,
      inbox: items,
      schedules: store.schedules(project.slug),
      nextRunOf,
      now,
      paused: store.pauseOf(project.slug),
    }),
  );
  const all = store.pauses.all();
  return { rows, inbox: items.length, ...(all ? { paused: { since: all.at } } : {}) };
}
