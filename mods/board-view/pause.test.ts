/** Pausing and resuming a project from its board (§3.1, §7.1), clicked through in the fake app. */
import { beforeEach, expect, test } from "bun:test";
import { click, draw, having, installFakeApp, LiveCx, resetApp, texts } from "../fake-app.js";
import { FakeEngine, openView, refusal } from "../fake-engine.js";

installFakeApp();

const BOARD = "/v1/projects/dash/board";
const since = "2026-12-01T08:00:00Z";
const board = { project: "dash", columns: [], lanes: [] };

let engine: FakeEngine;
let cx: LiveCx;

beforeEach(() => {
  resetApp();
  engine = new FakeEngine({
    "/v1/projects": { projects: [{ slug: "dash", name: "Dash" }] },
    [BOARD]: board,
    "/v1/inbox?project=dash": { items: [] },
  });
  cx = new LiveCx();
});

test("asks about the running agents, then says that it is paused until it is resumed", async () => {
  const view = await openView("board-view", { project: "dash" }, engine);
  click(draw(view), "pause", cx);
  click(draw(view), "pause-keep", cx);
  expect(having(draw(view), "id", "pause-end")).toEqual([]);
  expect(engine.sent).toEqual([]);

  click(draw(view), "pause", cx);
  const paused = { since, all: false };
  engine.onWrite = () => {
    engine.answers[BOARD] = { ...board, paused };
    return { paused, running: [] };
  };
  click(draw(view), "pause-finish", cx);
  await cx.settle();
  expect(texts(draw(view)).join("\n")).toContain("⏸ Paused since");

  engine.onWrite = () => {
    throw refusal("invalid_file", "runtime/paused.json is invalid");
  };
  click(draw(view), "resume", cx);
  await cx.settle();
  expect(texts(draw(view))).toContain("Not resumed: runtime/paused.json is invalid");
  expect(engine.sent.map((s) => s.path)).toEqual([
    "/v1/projects/dash/pause",
    "/v1/projects/dash/resume",
  ]);
});

test("while everything is paused, it says where to resume, and offers no Resume", async () => {
  engine.answers[BOARD] = { ...board, paused: { since, all: true } };
  const view = await openView("board-view", { project: "dash" }, engine);
  const root = draw(view);
  expect(texts(root).join("\n")).toContain("resume everything in the pulse");
  for (const id of ["pause", "resume"]) expect(having(root, "id", id)).toEqual([]);
});
