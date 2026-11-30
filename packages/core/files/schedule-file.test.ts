import { describe, expect, test } from "bun:test";
import { type Schedule, ScheduleSchema } from "../model/index.ts";
import { Random, schedule } from "./arbitrary.test-helpers.ts";
import { parseSchedule, SCHEDULE_FRONT_MATTER_ORDER, serialiseSchedule } from "./schedule-file.ts";

/** The example from §5.5. */
const EXAMPLE = `---
id: weekly-deps
cron: "0 6 * * 1"
timezone: Europe/Berlin
spawn_into: refined
enabled: true
skip_if_open: true      # default true
template:
  type: task
  title: "Update dependencies ({{date}})"
  labels: [node:gpu-box]
  risk: low
---
## Description
Update all direct dependencies to their latest minor versions…

## Acceptance criteria
- [ ] Lockfile updated, tests pass
`;

function parsed(text: string): Schedule {
  const result = parseSchedule(text);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.value;
}

function paths(text: string) {
  const result = parseSchedule(text);
  return result.ok ? [] : result.issues.map((i) => i.path);
}

describe("parseSchedule", () => {
  test("reads the spec's example", () => {
    const s = parsed(EXAMPLE);
    expect(s).toMatchObject({
      id: "weekly-deps",
      cron: "0 6 * * 1",
      spawn_into: "refined",
      skip_if_open: true,
      template: { type: "task", title: "Update dependencies ({{date}})", labels: ["node:gpu-box"] },
    });
    expect(s.body.startsWith("## Description\n")).toBe(true);
  });

  test("a template can't set key or status", () => {
    const withKey = EXAMPLE.replace("  type: task", "  key: DASH-1\n  type: task");
    expect(paths(withKey)).toEqual(["template.key"]);
    const withStatus = EXAMPLE.replace("  type: task", "  status: todo\n  type: task");
    expect(paths(withStatus)).toEqual(["template.status"]);
  });

  test("the template follows the ticket rules", () => {
    expect(paths(EXAMPLE.replace("  type: task", "  type: epic\n  parent: DASH-1"))).toEqual([
      "template.parent",
    ]);
    expect(paths(EXAMPLE.replace("[node:gpu-box]", '["node:"]'))).toEqual(["template.labels.0"]);
  });

  test("reports the line of a bad nested field", () => {
    const result = parseSchedule(EXAMPLE.replace("risk: low", "risk: huge"));
    expect(result.ok ? [] : result.issues).toEqual([
      expect.objectContaining({ path: "template.risk", line: 12 }),
    ]);
  });
});

describe("serialiseSchedule", () => {
  test("an unchanged schedule is written exactly as it was", () => {
    expect(serialiseSchedule(parsed(EXAMPLE), EXAMPLE)).toBe(EXAMPLE);
  });

  test("writes fields and template fields in the spec's order", () => {
    const s = parsed(EXAMPLE);
    const reordered = {
      body: s.body,
      template: { risk: "low", labels: ["node:gpu-box"], title: s.template.title, type: "task" },
      skip_if_open: true,
      enabled: true,
      spawn_into: "refined",
      timezone: "Europe/Berlin",
      cron: "0 6 * * 1",
      id: "weekly-deps",
    } as Schedule;
    expect(serialiseSchedule(reordered)).toBe(
      `---
id: weekly-deps
cron: 0 6 * * 1
timezone: Europe/Berlin
spawn_into: refined
enabled: true
skip_if_open: true
template:
  type: task
  title: Update dependencies ({{date}})
  labels: [node:gpu-box]
  risk: low
---
${s.body}`,
    );
  });

  test("a change to the template keeps the file's comments", () => {
    const s = parsed(EXAMPLE);
    const changed = { ...s, template: { ...s.template, risk: "med" } } as Schedule;
    const text = serialiseSchedule(changed, EXAMPLE);
    expect(text).toContain("skip_if_open: true # default true\n");
    expect(text).toContain("  risk: med\n");
    expect(parsed(text)).toEqual(changed);
  });

  test("a new template field goes in its place, before unknown fields", () => {
    const previous = EXAMPLE.replace("  risk: low\n", "  risk: low\n  owner: ana\n");
    const s = parsed(previous);
    const changed = { ...s, template: { ...s.template, agent: "never", priority: 1 } } as Schedule;
    const text = serialiseSchedule(changed, previous);
    expect(text).toContain(
      "  labels: [node:gpu-box]\n  priority: 1\n  risk: low\n  agent: never\n  owner: ana\n",
    );
  });
});

describe("round trip (property)", () => {
  const RUNS = 300;

  test(`serialise(parse(x)) = x for ${RUNS} generated schedules`, () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const s = schedule(new Random(seed));
      const x = serialiseSchedule(s);
      const result = parseSchedule(x);
      if (!result.ok) throw new Error(`seed ${seed}: ${JSON.stringify(result.issues)}\n${x}`);
      expect(result.value, `seed ${seed}`).toEqual(s);
      expect(serialiseSchedule(result.value), `seed ${seed}`).toBe(x);
      expect(serialiseSchedule(result.value, x), `seed ${seed}`).toBe(x);
    }
  });

  test(`a change written over the previous text reads back as the new schedule (${RUNS} runs)`, () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const r = new Random(seed);
      const before = schedule(r);
      const after = schedule(r);
      const text = serialiseSchedule(after, serialiseSchedule(before));
      const result = parseSchedule(text);
      if (!result.ok) throw new Error(`seed ${seed}: ${JSON.stringify(result.issues)}\n${text}`);
      expect(result.value, `seed ${seed}`).toEqual(after);
    }
  });

  test(`editing a file the engine wrote gives the same text as a fresh write (${RUNS} runs)`, () => {
    const templateFields = SCHEDULE_FRONT_MATTER_ORDER.nested?.template?.fields ?? [];
    let checked = 0;
    for (let seed = 1; seed <= RUNS; seed++) {
      const r = new Random(seed);
      const before = schedule(r);
      const other = schedule(r) as Record<string, unknown>;
      const after: Record<string, unknown> = { ...before };
      for (const field of ["timezone", "enabled", "skip_if_open", "cron", "spawn_into", "body"]) {
        if (!r.bool(0.4)) continue;
        if (other[field] === undefined) delete after[field];
        else after[field] = other[field];
      }
      const template: Record<string, unknown> = { ...before.template };
      const otherTemplate = other.template as Record<string, unknown>;
      for (const field of templateFields) {
        if (field === "type" || !r.bool(0.4)) continue;
        if (otherTemplate[field] === undefined) delete template[field];
        else template[field] = otherTemplate[field];
      }
      after.template = template;
      if (!ScheduleSchema.safeParse(after).success) continue;
      checked++;
      const fresh = serialiseSchedule(after as Schedule);
      expect(serialiseSchedule(after as Schedule, serialiseSchedule(before)), `seed ${seed}`).toBe(
        fresh,
      );
    }
    expect(checked).toBeGreaterThan(RUNS / 2);
  });
});
