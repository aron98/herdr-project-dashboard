/** Pausing and deleting a project in its settings (§3.1, §7.1), clicked through in the fake app. */
import { beforeEach, expect, test } from "bun:test";
import {
  argsOf,
  click,
  draw,
  having,
  installFakeApp,
  LiveCx,
  texts,
  typeInto,
} from "../fake-app.js";
import { FakeEngine, openView, refusal } from "../fake-engine.js";

installFakeApp();

const PREVIEW = {
  project: "dash",
  name: "Dash",
  tickets: 2,
  open_tickets: 1,
  runs: [],
  chats: 0,
  schedules: 0,
  worktrees: [],
  unmerged: [
    {
      node: "gpu-box",
      ticket: "DASH-1",
      branch: "board/DASH-1",
      commits: 2,
      uncommitted: 0,
      worktree: null,
    },
  ],
  issues: [],
  pull_requests: [{ ticket: "DASH-1", number: 7, url: "https://example.com/7" }],
  unknown_nodes: [],
  seen: "one",
};

let engine: FakeEngine;
let cx: LiveCx;

beforeEach(() => {
  const file = { version: "v1", settings: {}, effective: {}, sources: {} };
  engine = new FakeEngine({
    "/v1/settings": { ...file, file: "config.toml", restart_pending: [] },
    "/v1/projects": { projects: [{ slug: "dash", name: "Dash" }] },
    "/v1/projects/dash": {
      ...file,
      project: { slug: "dash", name: "Dash" },
      settings: { name: "Dash", key_prefix: "DASH", repo: "git@example.com:x/dash.git" },
    },
    "/v1/projects/dash/sync": { sync: null },
    "/v1/projects/dash/removal": PREVIEW,
  });
  cx = new LiveCx();
});

async function open() {
  const view = await openView("board-settings", { project: "dash" }, engine);
  view.sync();
  return view;
}

const offered = (view: Parameters<typeof draw>[0], id: string) =>
  having(draw(view), "id", id).some((el) => argsOf(el, "on_click") !== undefined);

test("pauses the project, letting its agents finish", async () => {
  const view = await open();
  click(draw(view), "pause", cx);
  engine.onWrite = () => ({
    paused: { since: "2026-12-01T08:00:00Z", all: false },
    running: [{ run: "r1", ticket: "DASH-1", node: "gpu-box" }],
  });
  click(draw(view), "pause-finish", cx);
  await cx.settle();
  expect(engine.sent).toEqual([
    { method: "POST", path: "/v1/projects/dash/pause", body: { agents: "finish" } },
  ]);
  expect(texts(draw(view))).toContain("Paused dash. 1 agent finishes its run: DASH-1 on gpu-box.");
});

test("names what isn't merged, and deletes only once its name is typed", async () => {
  const view = await open();
  click(draw(view), "delete-look", cx);
  await cx.settle();
  expect(texts(draw(view)).join("\n")).toContain("board/DASH-1 on gpu-box: 2 commits");
  expect(offered(view, "delete-confirm")).toBe(false);
  typeInto("the project's name", "Das", cx);
  expect(offered(view, "delete-confirm")).toBe(false);
  typeInto("the project's name", "Dash", cx);

  // It changed since: what it holds now shows, and is what the next try names.
  engine.onWrite = () => {
    throw refusal("confirmation_required", "it changed", {
      preview: { ...PREVIEW, tickets: 3, seen: "two" },
    });
  };
  click(draw(view), "delete-confirm", cx);
  await cx.settle();
  const said = texts(draw(view)).join("\n");
  expect(said).toContain("3 tickets");
  expect(said).toContain("Not deleted: it changed");

  click(draw(view), "delete-pulls-close", cx);
  engine.onWrite = () => ({
    project: "dash",
    commit: "abc",
    restore: "git -C /data checkout abc -- projects/dash",
    waiting_nodes: [],
    closed_pull_requests: [],
  });
  click(draw(view), "delete-confirm", cx);
  await cx.settle();
  expect(engine.sent.at(-1)).toEqual({
    method: "DELETE",
    path: "/v1/projects/dash",
    body: { name: "Dash", seen: "two", close_pull_requests: true },
  });
  expect(texts(draw(view)).join("\n")).toContain("git -C /data checkout abc -- projects/dash");
  expect(having(draw(view), "id", "delete-project")).toEqual([]);
});
