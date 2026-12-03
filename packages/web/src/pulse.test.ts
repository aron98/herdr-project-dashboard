import { describe, expect, test } from "bun:test";
import type { PulseRow } from "@herdr-board/core";
import { formatNextRun, rowView } from "./pulse.ts";

function row(fields: Partial<PulseRow> = {}): PulseRow {
  return {
    project: "dash",
    progress: { done: 7, total: 12, percent: 58 },
    inbox: 3,
    running: 2,
    blocked: 1,
    next_run: null,
    state: "blocked",
    ...fields,
  };
}

describe("rowView", () => {
  const now = new Date(2026, 11, 1, 9, 0);

  test("shows the drawer's columns (§3.1)", () => {
    expect(rowView(row(), now)).toEqual({
      project: "dash",
      state: "blocked",
      fill: 0.58,
      percent: "58%",
      inbox: 3,
      running: 2,
      blocked: 1,
      schedule: "",
    });
  });

  test("no counted tickets: no percentage", () => {
    const view = rowView(row({ progress: { done: 0, total: 0, percent: null } }), now);
    expect(view.percent).toBe("–");
    expect(view.fill).toBe(0);
  });

  test("the next run, else idle", () => {
    const at = new Date(2026, 11, 2, 6, 0).toISOString();
    expect(rowView(row({ next_run: { schedule: "s", at } }), now).schedule).toBe("⏲ Wed 06:00");
    expect(rowView(row({ state: "idle" }), now).schedule).toBe("✓ idle");
  });
});

describe("formatNextRun", () => {
  const now = new Date(2026, 11, 1, 9, 0);

  test("today, this week, later", () => {
    expect(formatNextRun(new Date(2026, 11, 1, 18, 5), now)).toBe("18:05");
    expect(formatNextRun(new Date(2026, 11, 3, 6, 0), now)).toBe("Thu 06:00");
    expect(formatNextRun(new Date(2027, 0, 12, 6, 0), now)).toBe("12 Jan 06:00");
  });
});
