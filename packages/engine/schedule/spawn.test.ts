/** The run rules without I/O (§10): `{{date}}`, the open ticket, the new ticket. */
import { describe, expect, test } from "bun:test";
import { DEFAULT_WORKFLOW, type Schedule, type Ticket, TicketSchema } from "@herdr-board/core";
import { fillDate, openTicketOf, scheduledTicket } from "./spawn.ts";

function ticket(key: string, status: string, created: string, schedule = "weekly"): Ticket {
  return { key, type: "task", title: key, status, schedule, body: "", created, updated: created };
}

describe("fillDate", () => {
  test("fills every {{date}} in strings, arrays and objects", () => {
    expect(
      fillDate({ a: "x {{date}} {{date}}", b: ["{{date}}"], c: 3, d: null }, "2026-12-07"),
    ).toEqual({ a: "x 2026-12-07 2026-12-07", b: ["2026-12-07"], c: 3, d: null });
  });
});

describe("openTicketOf", () => {
  test("the latest of the schedule's tickets that isn't done or cancelled", () => {
    const tickets = [
      ticket("D-1", "todo", "2026-12-01T00:00:00Z"),
      ticket("D-2", "in_progress", "2026-12-08T00:00:00Z"),
      ticket("D-3", "done", "2026-12-15T00:00:00Z"),
      ticket("D-4", "todo", "2026-12-20T00:00:00Z", "other"),
    ];
    expect(openTicketOf("weekly", tickets, DEFAULT_WORKFLOW)?.key).toBe("D-2");
    expect(
      openTicketOf(
        "weekly",
        [ticket("D-5", "cancelled", "2026-12-01T00:00:00Z")],
        DEFAULT_WORKFLOW,
      ),
    ).toBeUndefined();
  });

  test("a ticket in a state the workflow doesn't have counts as open", () => {
    const gone = ticket("D-1", "gone", "2026-12-01T00:00:00Z");
    expect(openTicketOf("weekly", [gone], DEFAULT_WORKFLOW)?.key).toBe("D-1");
  });
});

describe("scheduledTicket", () => {
  test("the template with the date, in spawn_into, with schedule set", () => {
    const schedule: Schedule = {
      id: "weekly",
      cron: "0 6 * * 1",
      spawn_into: "refined",
      template: { type: "task", title: "Deps {{date}}", priority: 2 },
      body: "For {{date}}\n",
    };
    const made = scheduledTicket(schedule, "D-9", "2026-12-07", new Date("2026-12-07T05:00:03Z"));
    expect(TicketSchema.parse(made)).toEqual({
      key: "D-9",
      type: "task",
      title: "Deps 2026-12-07",
      priority: 2,
      status: "refined",
      schedule: "weekly",
      body: "For 2026-12-07\n",
      created: "2026-12-07T05:00:03.000Z",
      updated: "2026-12-07T05:00:03.000Z",
    });
  });

  test("the template's permission sets are asked for by the schedule (§7.12)", () => {
    const schedule: Schedule = {
      id: "weekly-deps",
      cron: "0 6 * * 1",
      spawn_into: "refined",
      template: { type: "task", title: "Deps", permissions: ["registries"] },
      body: "",
    };
    const made = scheduledTicket(schedule, "D-9", "2026-12-07", new Date("2026-12-07T05:00:03Z"));
    expect(TicketSchema.parse(made).permissions).toEqual([
      { set: "registries", by: "schedule:weekly-deps" },
    ]);
  });
});
