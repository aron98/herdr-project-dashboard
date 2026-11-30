import { describe, expect, test } from "bun:test";
import { ScheduleFrontMatterSchema, ScheduleSchema } from "./schedule.ts";

/** The example of §5.5. */
const example = {
  id: "weekly-deps",
  cron: "0 6 * * 1",
  timezone: "Europe/Berlin",
  spawn_into: "refined",
  enabled: true,
  skip_if_open: true,
  template: {
    type: "task",
    title: "Update dependencies ({{date}})",
    labels: ["node:gpu-box"],
    risk: "low",
  },
};

function paths(value: unknown) {
  const result = ScheduleFrontMatterSchema.safeParse(value);
  return result.success ? [] : result.error.issues.map((i) => i.path.join("."));
}

describe("schedule", () => {
  test("accepts the spec's example", () => {
    expect(paths(example)).toEqual([]);
    expect(ScheduleSchema.safeParse({ ...example, body: "## Description\n" }).success).toBe(true);
  });

  test("accepts cron nicknames and six-field crons, and no time zone", () => {
    const { timezone: _, ...noZone } = example;
    expect(paths({ ...noZone, cron: "@daily" })).toEqual([]);
    expect(paths({ ...example, cron: "0 0 6 * * MON-FRI" })).toEqual([]);
  });

  test("keeps the cron as written", () => {
    expect(ScheduleFrontMatterSchema.parse({ ...example, cron: " 0 6 * * 1 " }).cron).toBe(
      " 0 6 * * 1 ",
    );
  });

  test.each([
    ["cron", "every monday"],
    ["cron", "   "],
    ["cron", "0 6 * *"],
    ["timezone", "Mars/Olympus_Mons"],
    ["id", "Weekly Deps"],
    ["spawn_into", ""],
    ["enabled", "yes"],
  ])("rejects %s = %j", (field, value) => {
    expect(paths({ ...example, [field]: value })).toContain(field);
  });

  test.each(["key", "status", "created", "updated", "schedule", "discovered_from"])(
    "a template can't set %s",
    (field) => {
      const template = { ...example.template, [field]: "DASH-1" };
      expect(paths({ ...example, template })).toContain(`template.${field}`);
    },
  );

  test("the template follows the ticket rules", () => {
    expect(paths({ ...example, template: { ...example.template, type: "chore" } })).toContain(
      "template.type",
    );
    expect(paths({ ...example, template: { type: "task" } })).toContain("template.title");
    expect(
      paths({ ...example, template: { ...example.template, type: "epic", parent: "DASH-1" } }),
    ).toContain("template.parent");
  });
});
