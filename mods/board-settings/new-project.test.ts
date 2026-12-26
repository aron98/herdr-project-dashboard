import { beforeEach, describe, expect, test } from "bun:test";
import {
  click,
  commands,
  draw,
  installFakeApp,
  LiveCx,
  textIn,
  texts,
  typeInto,
} from "../fake-app.js";
import { FakeEngine, openView, refusal } from "../fake-engine.js";

installFakeApp();

const NAME = "as the views show it";
const SLUG = "a-z, 0-9, - and _; can't change later";
const PREFIX = "DASH gives DASH-1; can't change later";
const REPO = "git@github.com:example/dash.git";

let engine: FakeEngine;
let cx: LiveCx;

beforeEach(() => {
  engine = new FakeEngine({
    "/v1/settings": {
      file: "config.toml",
      version: "v1",
      settings: {},
      effective: { nodes: { self: {}, "gpu-box": {} } },
      sources: {},
      restart_pending: [],
    },
    "/v1/projects": { projects: [] },
  });
  cx = new LiveCx();
  commands.length = 0;
});

async function open() {
  const view = await openView("board-settings", { page: "new-project" }, engine);
  view.sync();
  return view;
}

function fill() {
  typeInto(SLUG, "dash", cx);
  typeInto(NAME, "Dash", cx);
  typeInto(PREFIX, "DASH", cx);
  typeInto(REPO, "git@example.com:x/dash.git", cx);
}

describe("New project", () => {
  test("creates it with its clones and opens its board", async () => {
    const view = await open();
    expect(texts(draw(view))).toContain("Needs Slug, Name, Key prefix, Repository");
    fill();
    // The newest node's field: one per node of config.toml.
    typeInto("where the repository is cloned on this node", "~/src/dash", cx);
    click(draw(view), "project-node-gpu-box", cx);
    engine.onWrite = () => ({ project: { slug: "dash" } });
    click(draw(view), "project-create", cx);
    await cx.settle();
    expect(engine.sent).toEqual([
      {
        method: "POST",
        path: "/v1/projects",
        body: {
          slug: "dash",
          name: "Dash",
          key_prefix: "DASH",
          repo: "git@example.com:x/dash.git",
          default_node: "gpu-box",
          nodes: { "gpu-box": { clone: "~/src/dash" } },
        },
      },
    ]);
    expect(commands).toEqual([
      {
        name: "tab.new",
        args: { name: "Board · dash", mod: "board-view", props: { project: "dash" } },
      },
    ]);
    expect(view.page).toEqual({ kind: "project", slug: "dash" });
    expect(view.unsaved()).toBe(false);
  });

  test("a refusal stands under its field and keeps the form", async () => {
    const view = await open();
    fill();
    engine.onWrite = () => {
      throw refusal("project_exists", "dash exists already");
    };
    click(draw(view), "project-create", cx);
    await cx.settle();
    expect(texts(draw(view))).toContain("dash exists already");
    expect(texts(draw(view))).toContain("Not created: Slug has a problem");
    expect(textIn(NAME)).toBe("Dash");
    typeInto(SLUG, "dash2", cx);
    expect(texts(draw(view))).not.toContain("dash exists already");
  });

  test("closing the tab asks before a filled form is dropped", async () => {
    const view = await open();
    fill();
    click(draw(view), "close", cx);
    expect(texts(draw(view))).toContain("Unsaved settings: drop them and close?");
    click(draw(view), "keep-editing", cx);
    expect(textIn(NAME)).toBe("Dash");
  });
});
