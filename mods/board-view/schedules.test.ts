import { beforeEach, describe, expect, test } from "bun:test";
import {
  click,
  commands,
  draw,
  having,
  installFakeApp,
  LiveCx,
  overlays,
  textIn,
  texts,
  typeInto,
} from "../fake-app.js";
import { FakeEngine, openView, refusal } from "../fake-engine.js";
import { viewFromProps } from "./board.js";
import { board } from "./drawings.test-helpers.js";

installFakeApp();

const LIST = "/v1/projects/dash/schedules";
const CRON = "0 6 * * 1";

function schedule(more: Record<string, unknown> = {}) {
  return {
    id: "weekly",
    cron: CRON,
    spawn_into: "todo",
    template: { type: "task", title: "Update dependencies" },
    body: "All of them.",
    next_run: "2999-01-07T06:00:00Z",
    version: "v1",
    ...more,
  };
}

let engine: FakeEngine;
let cx: LiveCx;

beforeEach(() => {
  engine = new FakeEngine({
    "/v1/projects": { projects: [{ slug: "dash", name: "Dash" }] },
    "/v1/permissions": { sets: [{ name: "registries", description: "" }] },
    "/v1/projects/dash/workflow": {
      workflow: { states: [{ id: "todo", name: "To do", category: "todo" }] },
    },
    [LIST]: { schedules: [schedule()] },
  });
  cx = new LiveCx();
  commands.length = 0;
  overlays.length = 0;
});

const open = () => openView("board-view", { project: "dash", view: "schedules" }, engine);

test("viewFromProps: the board unless the schedules are asked for", () => {
  expect(viewFromProps({ project: "dash" })).toBe("board");
  expect(viewFromProps({ view: "schedules" })).toBe("schedules");
  expect(viewFromProps(null)).toBe("board");
});

describe("the schedules view", () => {
  test("lists the schedules; the switch disables one, based on its version", async () => {
    const view = await open();
    const root = draw(view);
    expect(texts(root)).toContain("Update dependencies");
    expect(having(root, "id", "schedule-editor")).toEqual([]);
    engine.onWrite = () => {
      engine.answers[LIST] = { schedules: [schedule({ enabled: false, version: "v2" })] };
      return {};
    };
    click(root, "schedule-switch-weekly", cx);
    await cx.settle();
    expect(engine.sent).toEqual([
      { method: "PATCH", path: `${LIST}/weekly?version=v1`, body: { enabled: false } },
    ]);
    expect(texts(draw(view))).toContain("disabled");
  });

  test("a refused switch says why", async () => {
    const view = await open();
    engine.onWrite = () => {
      throw refusal("schedule_conflict", "weekly changed since it was read");
    };
    click(draw(view), "schedule-switch-weekly", cx);
    await cx.settle();
    expect(texts(draw(view))).toContain("weekly not changed: weekly changed since it was read");
  });

  test("New schedule: the engine's problems stand under the field, then it is created", async () => {
    const view = await open();
    click(draw(view), "new-schedule", cx);
    typeInto("weekly-deps; can't change later", "nightly", cx);
    typeInto("0 6 * * 1", "nope", cx);
    typeInto("Update dependencies ({{date}})", "Report", cx);
    engine.onWrite = () => {
      throw refusal("invalid_schedule", "invalid", {
        problems: [{ field: "cron", message: "is no cron expression" }],
      });
    };
    click(draw(view), "schedule-save", cx);
    await cx.settle();
    let drawn = texts(draw(view));
    expect(drawn).toContain("is no cron expression");
    expect(drawn).toContain("Not saved: Cron has a problem");

    typeInto("0 6 * * 1", "0 7 * * *", cx);
    expect(texts(draw(view))).not.toContain("is no cron expression");
    const saved = schedule({ id: "nightly", cron: "0 7 * * *" });
    engine.onWrite = () => {
      engine.answers[LIST] = { schedules: [saved, schedule()] };
      return { schedule: saved };
    };
    click(draw(view), "schedule-save", cx);
    await cx.settle();
    expect(engine.sent.at(-1)).toMatchObject({
      method: "POST",
      path: LIST,
      body: { id: "nightly", cron: "0 7 * * *", spawn_into: "todo", template: { title: "Report" } },
    });
    drawn = texts(draw(view));
    expect(drawn).toContain("Saved");
    expect(having(draw(view), "id", "schedule-nightly")).toHaveLength(1);
  });

  test("a schedule called new opens as itself, and New schedule still starts another", async () => {
    engine.answers[LIST] = { schedules: [schedule({ id: "new" })] };
    const view = await open();
    click(draw(view), "new-schedule", cx);
    expect(textIn("0 6 * * 1")).toBe("");
    expect(having(draw(view), "id", "schedule-delete")).toEqual([]);
    click(draw(view), "schedule-new", cx);
    expect(textIn("0 6 * * 1")).toBe(CRON);
    expect(having(draw(view), "id", "schedule-delete")).toHaveLength(1);
  });

  test("a change elsewhere to an edited field asks; to another it is followed", async () => {
    const view = await open();
    click(draw(view), "schedule-weekly", cx);
    typeInto("0 6 * * 1", "0 7 * * 1", cx);
    const reread = async (more: Record<string, unknown>) => {
      engine.answers[LIST] = { schedules: [schedule(more)] };
      await view.schedules.read();
    };
    await reread({ version: "v2", body: "Only some." });
    expect(textIn("Markdown")).toBe("Only some.");
    expect(textIn("0 6 * * 1")).toBe("0 7 * * 1");
    expect(having(draw(view), "id", "schedule-conflict")).toEqual([]);

    await reread({ version: "v3", body: "Only some.", cron: "0 8 * * 1" });
    const root = draw(view);
    expect(texts(root)).toContain("Cron: now 0 8 * * 1; yours 0 7 * * 1");
    // Nothing is written over it before the person chose.
    expect(() => click(root, "schedule-save", cx)).toThrow("nothing to click");
    click(root, "schedule-keep-mine", cx);
    engine.onWrite = () => ({ schedule: schedule({ version: "v4", cron: "0 7 * * 1" }) });
    click(draw(view), "schedule-save", cx);
    await cx.settle();
    expect(engine.sent).toEqual([
      { method: "PATCH", path: `${LIST}/weekly?version=v3`, body: { cron: "0 7 * * 1" } },
    ]);
  });

  test("a save the engine finds based on an old version reads the schedule again", async () => {
    const view = await open();
    click(draw(view), "schedule-weekly", cx);
    typeInto("0 6 * * 1", "0 7 * * 1", cx);
    engine.onWrite = () => {
      engine.answers[LIST] = { schedules: [schedule({ version: "v2", cron: "0 8 * * 1" })] };
      throw refusal("schedule_conflict", "weekly changed since it was read");
    };
    click(draw(view), "schedule-save", cx);
    await cx.settle();
    expect(texts(draw(view))).toContain("Cron: now 0 8 * * 1; yours 0 7 * * 1");
    click(draw(view), "schedule-take-theirs", cx);
    expect(textIn("0 6 * * 1")).toBe("0 8 * * 1");
  });

  test("Delete asks first", async () => {
    const view = await open();
    click(draw(view), "schedule-weekly", cx);
    click(draw(view), "schedule-delete", cx);
    expect(engine.sent).toEqual([]);
    expect(texts(draw(view)).join()).toContain("The tickets it created stay.");
    engine.onWrite = () => {
      engine.answers[LIST] = { schedules: [] };
      return {};
    };
    click(draw(view), "schedule-delete-confirm", cx);
    await cx.settle();
    expect(engine.sent).toEqual([
      { method: "DELETE", path: `${LIST}/weekly?version=v1`, body: undefined },
    ]);
    expect(having(draw(view), "id", "schedule-editor")).toEqual([]);
  });

  test("unsaved edits ask before another schedule opens", async () => {
    const view = await open();
    click(draw(view), "schedule-weekly", cx);
    typeInto("0 6 * * 1", "0 7 * * 1", cx);
    click(draw(view), "new-schedule", cx);
    expect(texts(draw(view))).toContain("Leave without saving this schedule?");
    click(draw(view), "schedule-keep", cx);
    expect(textIn("0 6 * * 1")).toBe("0 7 * * 1");
    click(draw(view), "new-schedule", cx);
    click(draw(view), "schedule-leave", cx);
    expect(textIn("0 6 * * 1")).toBe("");
    expect(texts(draw(view))).toContain("New schedule");
  });

  test("without a project (the palette) one is picked first", async () => {
    const view = await openView("board-view", { view: "schedules" }, engine);
    click(draw(view), "pick-dash", cx);
    await cx.settle();
    expect(texts(draw(view))).toContain("Update dependencies");
  });
});

describe("the board's toolbar and picker", () => {
  test("open New ticket, New from prompt and Schedules for the project", async () => {
    engine.answers["/v1/projects/dash/board"] = board();
    const view = await openView("board-view", { project: "dash" }, engine);
    const root = draw(view);
    click(root, "new-ticket", cx);
    click(root, "new-from-prompt", cx);
    click(root, "open-schedules", cx);
    expect(overlays.map((o) => [o.mod, o.props])).toEqual([
      ["board-ticket", { new: true, project: "dash" }],
      ["board-ticket", { plan: true, project: "dash" }],
    ]);
    expect(commands.at(-1)).toMatchObject({
      name: "tab.new",
      args: { mod: "board-view", props: { project: "dash", view: "schedules" } },
    });
  });

  test("the project list offers New project, also while there is none", async () => {
    engine.answers["/v1/projects"] = { projects: [] };
    const view = await openView("board-view", {}, engine);
    click(draw(view), "new-project", cx);
    expect(commands).toEqual([
      {
        name: "tab.new",
        args: { name: "New project", mod: "board-settings", props: { page: "new-project" } },
      },
    ]);
  });
});
