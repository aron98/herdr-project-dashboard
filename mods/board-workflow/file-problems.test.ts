import { afterAll, beforeAll, expect, test } from "bun:test";
import { draw, installFakeApp, texts } from "../fake-app.js";
import { FakeEngine, openView } from "../fake-engine.js";

const app = installFakeApp();

// The app's drawing surface, which the canvas paints its arrows on.
const scope = globalThis as { window?: unknown };
const before = scope.window;
beforeAll(() => {
  scope.window = { paint_path: () => app.div() };
});
afterAll(() => {
  if (before === undefined) delete scope.window;
  else scope.window = before;
});

test("the editor names the engine's problems with the workflow's files", async () => {
  const { DEFAULT_WORKFLOW } = await import("@herdr-board/core");
  const file = (path: string) => ({ path, field: "states.0", message: "needs a name" });
  const engine = new FakeEngine({
    "/v1/projects/dash/workflow": {
      project: "dash",
      workflow: DEFAULT_WORKFLOW,
      customised: false,
      global: false,
      profiles: ["implementer", "reviewer"],
    },
    "/v1/projects/dash/tickets": { tickets: [] },
    "/v1/projects/dash/schedules": { schedules: [] },
    "/v1/health": {
      problems: {
        invalid_files: [file("projects/dash/workflow.toml"), file("projects/other/workflow.toml")],
      },
    },
  });
  const view = await openView("board-workflow", { project: "dash" }, engine);
  const expected = "projects/dash/workflow.toml states.0: needs a name";
  // While the workflow can't be read, too.
  expect(texts(draw(view))).toContain(expected);
  view.sync();
  const drawn = texts(draw(view));
  expect(drawn).toContain(`⚠ ${expected}`);
  expect(drawn.join()).not.toContain("projects/other");
});
