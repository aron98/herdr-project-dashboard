/** The ticket dialog's Issue line (§3.1, §14), clicked through in the fake app. */
import { beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_WORKFLOW } from "@herdr-board/core";
import { argsOf, click, draw, having, installFakeApp, LiveCx, texts } from "../fake-app.js";
import { FakeEngine, openView, refusal } from "../fake-engine.js";

installFakeApp();

const PATH = "/v1/tickets/DASH-1";
const SYNC = {
  issue: { number: 12, url: "https://github.com/example/dash/issues/12" },
  last_synced: "2026-12-16T10:00:00Z",
  conflicts: [] as unknown[],
  outside: [] as string[],
  github_only: [],
  left: [],
  pending: [] as string[],
  held: false,
  local_comments: 0,
};

let engine: FakeEngine;
let cx: LiveCx;

function detail(ticket: Record<string, unknown>, sync?: Record<string, unknown>) {
  return {
    project: "dash",
    ticket: {
      key: "DASH-1",
      type: "task",
      title: "Mirror me",
      status: "in_progress",
      labels: [],
      depends_on: [],
      created: "2026-12-16T09:00:00Z",
      updated: "2026-12-16T09:00:00Z",
      body: "",
      ...ticket,
    },
    ...(sync && { sync: { ...SYNC, ...sync } }),
  };
}

beforeEach(() => {
  engine = new FakeEngine({
    [PATH]: detail({}, {}),
    "/v1/projects/dash/workflow": { workflow: DEFAULT_WORKFLOW },
  });
  cx = new LiveCx();
});

async function open(props: Record<string, unknown> = {}) {
  const view = await openView("board-ticket", { ticket: "DASH-1", ...props }, engine);
  view.sync();
  view.followWorkflow();
  await view.workflow.reload();
  view.sync();
  return view;
}
const said = (view: Parameters<typeof draw>[0]) => texts(draw(view)).join("\n");

describe("the Issue line", () => {
  test("links the issue, says when it was synced, and what isn't on GitHub", async () => {
    engine.answers[PATH] = detail(
      { labels: ["ui", "node:gpu-box"] },
      { outside: ["https://github.com/example/other/issues/4"], pending: ["parent"] },
    );
    const view = await open();
    for (const text of ["#12", "synced 2026-12-16", "Its parent isn't on GitHub yet"]) {
      expect(said(view)).toContain(text);
    }
    expect(said(view)).toContain("Only on the board, not on the issue: node:gpu-box");
    click(draw(view), "issue-link", cx);
    click(draw(view), "issue-outside-0", cx);
    expect(cx.opened).toEqual([SYNC.issue.url, "https://github.com/example/other/issues/4"]);
  });

  test("isn't there in a project that isn't linked", async () => {
    engine.answers[PATH] = detail({});
    expect(texts(draw(await open()))).not.toContain("Issue");
  });

  test("a conflict shows both values; Take GitHub's settles it", async () => {
    engine.answers[PATH] = detail(
      {},
      {
        conflicts: [
          { field: "title", board: "Board's", github: "GitHub's" },
          { field: "body", board: "One\nTwo\n", github: "One\nThree\n" },
        ],
      },
    );
    const view = await open();
    expect(said(view)).toContain("Board: Board's");
    expect(said(view)).toContain("GitHub: GitHub's");
    expect(having(draw(view), "id", "conflict-diff-body")).toHaveLength(1);
    engine.onWrite = () => {
      engine.answers[PATH] = detail({ title: "GitHub's" }, {});
      return {};
    };
    click(draw(view), "take-github-title", cx);
    // One choice at a time.
    expect(argsOf(having(draw(view), "id", "take-board-body")[0] as never, "on_click")).toBe(
      undefined,
    );
    await cx.settle();
    expect(engine.sent).toEqual([
      { method: "POST", path: `${PATH}/sync/resolve`, body: { field: "title", take: "github" } },
    ]);
    expect(having(draw(view), "id", "take-github-title")).toEqual([]);
  });

  test("a refused choice says why and leaves the conflict", async () => {
    engine.answers[PATH] = detail(
      {},
      { conflicts: [{ field: "status", board: "todo", github: "done" }] },
    );
    const view = await open();
    engine.onWrite = () => {
      throw refusal("transition_refused", "no transition from todo to done");
    };
    click(draw(view), "take-github-status", cx);
    await cx.settle();
    expect(said(view)).toContain("no transition from todo to done");
    expect(having(draw(view), "id", "take-board-status")).toHaveLength(1);
  });
});

describe("a ticket made of an outsider's issue (§14.7)", () => {
  test("Accept accepts it", async () => {
    engine.answers[PATH] = detail({ from_outside: "waiting" }, {});
    const view = await open();
    engine.onWrite = () => {
      engine.answers[PATH] = detail({ from_outside: "accepted" }, {});
      return {};
    };
    click(draw(view), "accept", cx);
    await cx.settle();
    expect(engine.sent).toEqual([{ method: "POST", path: `${PATH}/accept`, body: undefined }]);
    expect(having(draw(view), "id", "accept")).toEqual([]);
    expect(said(view)).toContain("Accepted DASH-1");
  });

  test("a stopped run of it offers no Restart until then", async () => {
    const run = {
      id: "r_1",
      kind: "implement",
      project: "dash",
      ticket: "DASH-1",
      profile: "implementer",
      node: "self",
      terminal: "self/t1",
      worktree: "/w",
      branch: "dash-1",
      state: "stopped",
      started_at: "2026-12-16T10:00:00Z",
      ended_at: "2026-12-16T11:00:00Z",
    };
    const { runsPath } = await import("./lib/board-agent.js");
    engine.answers[runsPath("DASH-1") as string] = { runs: [run] };
    engine.answers[PATH] = detail({ from_outside: "waiting" }, {});
    const waiting = said(await open({ tab: "runs" }));
    expect(waiting).toContain("Take over");
    expect(waiting).toContain("Restart shows once you accept the ticket");
    engine.answers[PATH] = detail({ from_outside: "accepted" }, {});
    const accepted = texts(draw(await open({ tab: "runs" })));
    expect(accepted.some((t) => t.startsWith("Restart"))).toBe(true);
    expect(accepted.join("\n")).not.toContain("once you accept");
  });
});

describe("another ticket is shown when the answer comes", () => {
  const OTHER = "/v1/tickets/DASH-2";
  const waiting = {
    conflicts: [{ field: "priority", board: 1, github: 2 }],
  };
  test.each([
    ["accept", `${PATH}/accept`, undefined],
    ["take-board-priority", `${PATH}/sync/resolve`, { field: "priority", take: "board" }],
    ["take-github-priority", `${PATH}/sync/resolve`, { field: "priority", take: "github" }],
  ])("%s", async (button, path, body) => {
    const outside = { from_outside: "waiting" };
    engine.answers[PATH] = detail(outside, waiting);
    engine.answers[OTHER] = detail({ ...outside, key: "DASH-2", title: "Other" }, waiting);
    const view = await open();
    const { promise, reject } = Promise.withResolvers<unknown>();
    engine.onWrite = () => promise;
    click(draw(view), button, cx);
    view.goTo("DASH-2", cx);
    await view.detail.reload();
    view.sync();
    reject(refusal("no_conflict", "nothing waits"));
    await cx.settle();
    // It went to the ticket it was clicked on, and the other one still offers its own.
    expect(engine.sent).toEqual([{ method: "POST", path, body }]);
    expect(said(view)).not.toContain("nothing waits");
    engine.onWrite = () => ({});
    click(draw(view), button, cx);
    await cx.settle();
    expect(engine.sent.at(-1)?.path).toBe(path.replace("DASH-1", "DASH-2"));
  });
});
