import { describe, expect, test } from "bun:test";
import type { ScheduleView } from "../model/schedule.ts";
import type { State } from "../model/workflow.ts";
import {
  agentsText,
  cloneField,
  createProblems,
  deleteScheduleQuestion,
  editSchedule,
  followSchedule,
  isScheduleConflict,
  keepMySchedule,
  missingProjectFields,
  newProjectBody,
  newProjectProblems,
  newTicketBody,
  newTicketSets,
  nextRunText,
  planOutcome,
  projectFormDirty,
  scheduleConflicts,
  scheduleDirty,
  scheduleForm,
  scheduleLine,
  scheduleProblems,
  scheduleRequest,
  scheduleSaved,
  scheduleText,
  takeTheirSchedule,
  toggleListed,
} from "./index.ts";

const refusal = (code: string, details: Record<string, unknown> = {}, message = "No.") => ({
  code,
  details,
  message,
});

describe("new ticket", () => {
  test("sends the type and title, and what was filled in", () => {
    expect(newTicketBody({})).toEqual({ type: "task", title: "" });
    expect(
      newTicketBody({
        title: " Pulse ",
        type: "bug",
        labels: "a, b",
        priority: "3",
        depends_on: "DASH-1",
        permissions: "+mail",
        body: "## Description\n",
      }),
    ).toEqual({
      title: "Pulse",
      type: "bug",
      labels: ["a", "b"],
      depends_on: ["DASH-1"],
      permissions: ["mail"],
      body: "## Description\n",
    });
  });

  test("problems name the field, and say nothing was created", () => {
    const problems = createProblems(
      refusal("invalid_ticket", { problems: [{ field: "depends_on.0", message: "no ticket" }] }),
      { depends_on: ["DASH-9"] },
    );
    expect(problems.message).toBe("Not created: Depends on has a problem");
    expect(problems.fields.get("depends_on")).toEqual(['"DASH-9": no ticket']);
    expect(createProblems(refusal("unknown_permission_set"), {}).fields.get("permissions")).toEqual(
      ["No."],
    );
  });

  test("offers the sets that aren't every run's", () => {
    const sets = ["default", "readonly", "mail"].map((name) => ({ name, description: "x" }));
    expect(newTicketSets(sets).available).toEqual([{ name: "mail", description: "x" }]);
  });
});

test("a planning run that failed to start reads as a failure", () => {
  expect(planOutcome({ run: { id: "r_1", state: "working" } })).toMatchObject({ error: false });
  expect(planOutcome({ run: { id: "r_1", state: "failed", error: "no clone" } })).toEqual({
    text: "Planning run r_1 failed: no clone",
    error: true,
  });
});

describe("new project", () => {
  test("sends the settings and the clones by node", () => {
    expect(
      newProjectBody({
        slug: "dash ",
        name: "Dash",
        base_branch: " ",
        max_agents: "2",
        [cloneField("gpu-box")]: "~/src/dash",
        [cloneField("self")]: "",
      }),
    ).toEqual({
      slug: "dash",
      name: "Dash",
      max_agents: 2,
      nodes: { "gpu-box": { clone: "~/src/dash" } },
    });
    expect(newProjectBody({ max_agents: "two" })).toEqual({ max_agents: "two" });
  });

  test("knows what is missing and whether anything was typed", () => {
    expect(missingProjectFields({ slug: "dash" })).toEqual(["Name", "Key prefix", "Repository"]);
    expect(projectFormDirty({ slug: " " })).toBe(false);
    expect(projectFormDirty({ slug: "d" })).toBe(true);
  });

  test("problems show under their field", () => {
    const invalid = newProjectProblems(
      refusal("invalid_settings", {
        problems: [
          { field: "nodes.gpu-box.clone", message: "must be a path" },
          { field: "review.policy", message: "odd" },
        ],
      }),
    );
    expect(invalid.fields.get("clone:gpu-box")).toEqual(["must be a path"]);
    expect(invalid.message).toBe("Not created: review.policy: odd");
    expect(newProjectProblems(refusal("project_exists")).fields.get("slug")).toEqual(["No."]);
    expect(newProjectProblems(refusal("key_prefix_taken")).fields.get("key_prefix")).toEqual([
      "No.",
    ]);
    expect(newProjectProblems(refusal("unreachable")).message).toBe("Not created: No.");
  });
});

const STATES = [
  { id: "triage", name: "Triage", category: "todo", on_enter: [{ effect: "notify" }] },
  { id: "todo", name: "To do", category: "todo" },
] as State[];

const WEEKLY: ScheduleView = {
  id: "weekly-deps",
  cron: "0 6 * * 1",
  spawn_into: "todo",
  template: { type: "task", title: "Update", labels: ["a"], permissions: ["mail"] },
  body: "Do it.",
  next_run: "2026-12-07T05:00:00.000Z",
  version: "v1",
};
const elsewhere = (change: Partial<ScheduleView>): ScheduleView => ({
  ...WEEKLY,
  version: "v2",
  ...change,
});

describe("schedules", () => {
  test("a line says when it runs next, or that it doesn't", () => {
    expect(scheduleLine(WEEKLY)).toMatchObject({
      title: "Update",
      when: "0 6 * * 1 · the host's time zone",
      enabled: true,
    });
    expect(nextRunText(WEEKLY)).toMatch(/^⏲ (Sun|Mon) 2026-12-0[67] \d\d:\d\d$/);
    expect(nextRunText({ enabled: false, next_run: null })).toBe("disabled");
    expect(nextRunText({ next_run: null })).toBe("never runs");
  });

  test("a new schedule is sent whole, in the first state that doesn't notify", () => {
    let form = scheduleForm(null);
    expect(scheduleDirty(form)).toBe(false);
    form = editSchedule(form, "id", "weekly", STATES);
    form = editSchedule(form, "cron", "0 6 * * 1", STATES);
    form = editSchedule(form, "title", "Update", STATES);
    expect(scheduleRequest("dash", form, STATES)).toEqual({
      method: "POST",
      path: "/v1/projects/dash/schedules",
      body: {
        id: "weekly",
        cron: "0 6 * * 1",
        spawn_into: "todo",
        enabled: true,
        skip_if_open: true,
        template: { title: "Update", type: "task", priority: 3 },
        body: "",
      },
    });
  });

  test("an edit sends only what changed, with the version it is based on", () => {
    let form = scheduleForm(WEEKLY);
    form = editSchedule(form, "labels", "a,");
    expect(scheduleDirty(form)).toBe(false);
    form = editSchedule(form, "cron", "0 7 * * 1");
    form = editSchedule(form, "permissions", toggleListed("mail", "mail"));
    form = editSchedule(form, "labels", "");
    expect(scheduleRequest("dash", form)).toEqual({
      method: "PATCH",
      path: "/v1/projects/dash/schedules/weekly-deps?version=v1",
      body: { cron: "0 7 * * 1", template: { labels: null, permissions: null } },
    });
    expect(toggleListed("a", "b")).toBe("a, b");
  });

  test("a change elsewhere to a field nobody edits is followed", () => {
    const form = editSchedule(scheduleForm(WEEKLY), "cron", "0 7 * * 1");
    const next = followSchedule(form, elsewhere({ body: "Do more." }));
    expect(scheduleConflicts(next)).toEqual([]);
    expect(next.base?.version).toBe("v2");
    expect(scheduleText(next, "body")).toBe("Do more.");
    expect(scheduleText(next, "cron")).toBe("0 7 * * 1");
  });

  test("a change elsewhere to an edited field asks, and the save stays on the old version", () => {
    const form = followSchedule(
      editSchedule(scheduleForm(WEEKLY), "cron", "0 7 * * 1"),
      elsewhere({ cron: "0 8 * * 1" }),
    );
    expect(scheduleConflicts(form)).toEqual([
      { field: "cron", label: "Cron", theirs: "0 8 * * 1", mine: "0 7 * * 1" },
    ]);
    expect(scheduleRequest("dash", form).path).toEndWith("?version=v1");
    const mine = keepMySchedule(form);
    expect(scheduleRequest("dash", mine).path).toEndWith("?version=v2");
    expect(scheduleText(mine, "cron")).toBe("0 7 * * 1");
    const theirs = takeTheirSchedule(form);
    expect(scheduleDirty(theirs)).toBe(false);
    expect(scheduleText(theirs, "cron")).toBe("0 8 * * 1");
  });

  test("what is typed during a save stays an edit after it", () => {
    const sent = editSchedule(scheduleForm(WEEKLY), "cron", "0 7 * * 1");
    const typed = editSchedule(sent, "title", "Update all");
    const after = scheduleSaved(typed, sent.edits, elsewhere({ cron: "0 7 * * 1" }));
    expect(after.edits).toEqual({ title: "Update all" });
    expect(after.base?.version).toBe("v2");
  });

  test("problems show under the schedule's and the template's fields", () => {
    const problems = scheduleProblems(
      refusal("invalid_schedule", {
        problems: [
          { field: "cron", message: "bad" },
          { field: "template.labels.1", message: "twice" },
        ],
      }),
    );
    expect(problems.message).toBe("Not saved: Cron, Labels have problems");
    expect(problems.fields.get("labels")).toEqual(["entry 2: twice"]);
    expect(scheduleProblems(refusal("schedule_exists")).fields.has("id")).toBe(true);
    expect(isScheduleConflict(refusal("schedule_conflict"))).toBe(true);
    expect(deleteScheduleQuestion("weekly")).toContain("stay");
  });
});

test("a node's agents: what the limit counts, apart from chats and ended runs' terminals", () => {
  const full = { running_agents: 3, max_agents: 3, chat_agents: 0, finished_agents: 4 };
  expect(agentsText(full)).toBe("3 of 3 running, 4 finished and still open");
  expect(agentsText({ ...full, chat_agents: 2, finished_agents: null })).toBe(
    "3 of 3 running, 2 chats",
  );
  // An engine from before the last two.
  expect(agentsText({ running_agents: 1, max_agents: null })).toBe("1 running");
  expect(agentsText({ running_agents: null })).toBeNull();
});
