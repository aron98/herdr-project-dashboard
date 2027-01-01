import { beforeEach, describe, expect, test } from "bun:test";
import {
  click,
  closedOverlays,
  draw,
  having,
  installFakeApp,
  LiveCx,
  textIn,
  texts,
  typeInto,
} from "../fake-app.js";
import { FakeEngine, openView, refusal } from "../fake-engine.js";
import { createBlocker, startFromProps } from "./ticket.js";

installFakeApp();

let engine: FakeEngine;
let cx: LiveCx;

beforeEach(() => {
  engine = new FakeEngine({
    "/v1/projects": { projects: [{ slug: "dash", name: "Dash" }] },
    "/v1/permissions": {
      sets: [
        { name: "default", description: "" },
        { name: "registries", description: "Package registries" },
      ],
    },
  });
  cx = new LiveCx();
  closedOverlays.length = 0;
});

test("startFromProps: a new ticket or a plan, with a project or without", () => {
  expect(startFromProps({ new: true, project: "dash" })).toEqual({ kind: "new", project: "dash" });
  expect(startFromProps({ plan: true })).toEqual({ kind: "plan", project: null });
  expect(startFromProps({ ticket: "DASH-1" })).toBeNull();
  expect(startFromProps(null)).toBeNull();
});

test("createBlocker: a project, then a title", () => {
  expect(createBlocker(null, { title: "A" })).toBe("Pick the project first");
  expect(createBlocker("dash", { title: "  " })).toBe("A new ticket needs a title");
  expect(createBlocker("dash", { title: "A" })).toBeNull();
});

describe("New ticket", () => {
  const TITLE = "Title";
  const DEPENDS_ON = "DASH-3 DASH-4";

  test("creates it with its fields, then shows it", async () => {
    const view = await openView("board-ticket", { new: true, project: "dash" }, engine);
    let root = draw(view);
    expect(texts(root)).toContain("New ticket · dash");
    expect(having(root, "id", "tab-runs")).toEqual([]);
    click(root, "create", cx);
    expect(texts(draw(view))).toContain("A new ticket needs a title");
    expect(engine.sent).toEqual([]);

    typeInto(TITLE, "From the app", cx);
    click(draw(view), "type-bug", cx);
    // Every set but the default can be asked for (§7.12).
    root = draw(view);
    expect(having(root, "id", "set-ask-default")).toEqual([]);
    click(root, "set-ask-registries", cx);
    typeInto(DEPENDS_ON, "NOPE", cx);

    engine.onWrite = () => {
      throw refusal("invalid_ticket", "invalid", {
        problems: [{ field: "depends_on.0", message: "unknown ticket" }],
      });
    };
    click(draw(view), "create", cx);
    await cx.settle();
    click(draw(view), "tab-dependencies", cx);
    expect(texts(draw(view)).join()).toContain("unknown ticket");
    expect(texts(draw(view)).join()).toContain("Not created: Depends on has a problem");

    typeInto(DEPENDS_ON, "", cx);
    const ticket = {
      key: "DASH-1",
      type: "bug",
      title: "From the app",
      status: "todo",
      body: "",
      created: "",
      updated: "",
    };
    engine.onWrite = () => ({ ticket });
    engine.answers["/v1/tickets/DASH-1"] = {
      project: "dash",
      ticket,
      depends_on: [],
      dependents: [],
      children: [],
    };
    click(draw(view), "create", cx);
    await cx.settle();
    expect(engine.sent.at(-1)).toEqual({
      method: "POST",
      path: "/v1/projects/dash/tickets",
      body: { type: "bug", title: "From the app", permissions: ["registries"] },
    });
    expect(view.key).toBe("DASH-1");
    expect(view.creating).toBeNull();
    expect(view.dirty()).toBe(false);
    view.tab = "details";
    root = draw(view);
    expect(texts(root)).toContain("Created DASH-1");
    expect(having(root, "id", "tab-runs")).toHaveLength(1);
  });

  test("from the palette the project is picked first", async () => {
    const view = await openView("board-ticket", { new: true }, engine);
    typeInto(TITLE, "A", cx);
    click(draw(view), "create", cx);
    expect(texts(draw(view))).toContain("Pick the project first");
    click(draw(view), "project-dash", cx);
    engine.onWrite = () => {
      throw refusal("offline", "Engine unreachable");
    };
    click(draw(view), "create", cx);
    await cx.settle();
    expect(engine.sent[0]?.path).toBe("/v1/projects/dash/tickets");
    // Refused: the form stays as typed.
    expect(texts(draw(view))).toContain("Not created: Engine unreachable");
    expect(textIn(TITLE)).toBe("A");
  });

  test("Esc asks before a filled form is closed", async () => {
    const props = { new: true, project: "dash", overlay: "o1" };
    const view = await openView("board-ticket", props, engine);
    typeInto(TITLE, "A", cx);
    click(draw(view), "esc", cx);
    expect(closedOverlays).toEqual([]);
    click(draw(view), "discard", cx);
    expect(closedOverlays).toEqual(["o1"]);
  });
});

describe("New from prompt", () => {
  const PROMPT = "Add dark mode to the settings page, and tests for it";
  const start = (view: Parameters<typeof draw>[0]) => click(draw(view), "plan-start", cx);

  test("starts a planning run and closes the dialog", async () => {
    const props = { plan: true, project: "dash", overlay: "o2" };
    const view = await openView("board-ticket", props, engine);
    expect(() => start(view)).toThrow("nothing to click");
    typeInto(PROMPT, "Break it down", cx);
    engine.onWrite = () => ({ run: { id: "r1", state: "starting" } });
    start(view);
    await cx.settle();
    expect(engine.sent).toEqual([
      { method: "POST", path: "/v1/projects/dash/plan", body: { prompt: "Break it down" } },
    ]);
    expect(closedOverlays).toEqual(["o2"]);
  });

  test("a refusal, or a run that failed to start, keeps the prompt", async () => {
    const view = await openView("board-ticket", { plan: true }, engine);
    typeInto(PROMPT, "Break it down", cx);
    expect(() => start(view)).toThrow("nothing to click");
    click(draw(view), "project-dash", cx);
    engine.onWrite = () => {
      throw refusal("dispatch_unavailable", "The engine can't start runs.");
    };
    start(view);
    await cx.settle();
    expect(texts(draw(view))).toContain("The engine can't start runs.");
    engine.onWrite = () => ({ run: { id: "r1", state: "failed", error: "no node" } });
    start(view);
    await cx.settle();
    expect(texts(draw(view))).toContain("Planning run r1 failed: no node");
    expect(textIn(PROMPT)).toBe("Break it down");
  });

  test("Esc asks before a typed prompt is thrown away", async () => {
    const props = { plan: true, project: "dash", overlay: "o3" };
    const view = await openView("board-ticket", props, engine);
    typeInto(PROMPT, "Break it down", cx);
    click(draw(view), "plan-esc", cx);
    expect(closedOverlays).toEqual([]);
    click(draw(view), "plan-discard", cx);
    expect(closedOverlays).toEqual(["o3"]);
  });
});
