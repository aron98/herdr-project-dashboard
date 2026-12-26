/** A board card for tests, with the fields given. */
import type { Card } from "@herdr-board/core";

export function card(fields: Partial<Card> = {}): Card {
  return {
    key: "DASH-1",
    title: "Pulse drawer",
    type: "task",
    status: "todo",
    state: "ready",
    dimmed: false,
    priority: null,
    labels: [],
    node: null,
    risk: null,
    not_before: null,
    due: null,
    deferred: false,
    overdue: false,
    depends_on: [],
    waiting_for: [],
    no_criteria: false,
    run: null,
    node_warning: null,
    pr: null,
    issue: null,
    ...fields,
  };
}
