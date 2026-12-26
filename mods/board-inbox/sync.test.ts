/** The issue sync's items in the inbox (§3.1, §14), clicked through in the fake app. */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  argsOf,
  click,
  commands,
  draw,
  having,
  installFakeApp,
  LiveCx,
  texts,
} from "../fake-app.js";
import { FakeEngine, openView, refusal } from "../fake-engine.js";

installFakeApp();

const base = { project: "dash", title: "Mirror me", since: "2026-12-16T08:00:00Z", rank: 1 };
const CONFLICT = {
  ...base,
  id: "sync_conflict:dash:DASH-1",
  kind: "sync_conflict",
  ticket: "DASH-1",
  conflicts: [
    { field: "priority", board: 1, github: 2 },
    { field: "body", board: "One\n", github: "Two\n" },
  ],
};
const OUTSIDE = {
  ...base,
  id: "triage:dash:DASH-2",
  kind: "triage",
  ticket: "DASH-2",
  awaits_acceptance: true,
};
const TRIAGE = { ...base, id: "triage:dash:DASH-3", kind: "triage", ticket: "DASH-3" };
const FAILED = { ...base, id: "sync_failed:dash", kind: "sync_failed", ticket: null, title: null };

let engine: FakeEngine;
let cx: LiveCx;

beforeEach(() => {
  engine = new FakeEngine({ "/v1/inbox": { items: [CONFLICT, OUTSIDE, TRIAGE, FAILED] } });
  cx = new LiveCx();
  commands.length = 0;
});

const open = () => openView("board-inbox", {}, engine);
type View = Awaited<ReturnType<typeof open>>;
const has = (view: View, id: string) => having(draw(view), "id", id).length > 0;
function press(view: View, key: string) {
  const root = having(draw(view), "id", "board-inbox")[0];
  const handler = root && argsOf(root, "on_key_down")?.[0];
  (handler as (e: { key: string }, cx: LiveCx) => void)({ key }, cx);
}

test("a conflict's fields are settled one by one under its line", async () => {
  const view = await open();
  expect(texts(draw(view)).join("\n")).toContain("GitHub: 2");
  expect(has(view, "conflict-diff-body")).toBe(true);
  engine.onWrite = () => {
    engine.answers["/v1/inbox"] = {
      items: [{ ...CONFLICT, conflicts: CONFLICT.conflicts.slice(1) }],
    };
    return {};
  };
  click(draw(view), "take-board-priority", cx);
  await cx.settle();
  expect(engine.sent).toEqual([
    {
      method: "POST",
      path: "/v1/tickets/DASH-1/sync/resolve",
      body: { field: "priority", take: "board" },
    },
  ]);
  expect(has(view, "take-board-priority")).toBe(false);
  engine.onWrite = () => {
    throw refusal("no_conflict", "nothing waits");
  };
  click(draw(view), "take-github-body", cx);
  await cx.settle();
  expect(texts(draw(view)).join("\n")).toContain("nothing waits");
});

test("Accept, by click or a, only on a triage item that waits for it", async () => {
  const view = await open();
  expect(has(view, "accept")).toBe(false);
  press(view, "a");
  view.selected = 2;
  expect(has(view, "accept")).toBe(false);
  press(view, "a");
  await cx.settle();
  expect(engine.sent).toEqual([]);
  view.selected = 1;
  click(draw(view), "accept", cx);
  await cx.settle();
  press(view, "a");
  await cx.settle();
  const accept = { method: "POST", path: "/v1/tickets/DASH-2/accept", body: undefined };
  expect(engine.sent).toEqual([accept, accept]);
  expect(texts(draw(view)).join("\n")).toContain("Accepted DASH-2");
});

test("a failed sync opens the project's settings on its Issue sync", async () => {
  const view = await open();
  view.selected = 3;
  press(view, "enter");
  expect(commands).toEqual([
    {
      name: "tab.new",
      args: {
        name: "Settings · dash",
        mod: "board-settings",
        props: { project: "dash", section: "sync" },
      },
    },
  ]);
});

describe("what changes between the line and the answer", () => {
  const LATER = { ...OUTSIDE, id: "triage:dash:DASH-4", ticket: "DASH-4" };
  const accept = (key: string) => ({
    method: "POST",
    path: `/v1/tickets/${key}/accept`,
    body: undefined,
  });
  /** The inbox with these items by now. */
  const become = async (view: View, items: unknown[]) => {
    engine.answers["/v1/inbox"] = { items };
    await view.inbox.reload();
  };
  /** An inbox with the line of `item` selected. */
  const on = async (items: { id: string }[], item: { id: string }) => {
    engine.answers["/v1/inbox"] = { items };
    const view = await open();
    draw(view);
    view.selected = items.indexOf(item);
    draw(view);
    return view;
  };

  test.each([
    ["a line comes above it", [CONFLICT, LATER, OUTSIDE]],
    ["a line above it goes", [OUTSIDE, LATER]],
  ])("Accept by a, when %s, is the selected ticket's", async (_what, items) => {
    const view = await on([CONFLICT, OUTSIDE, LATER], OUTSIDE);
    await become(view, items);
    press(view, "a");
    await cx.settle();
    expect(engine.sent).toEqual([accept("DASH-2")]);
  });

  test("Accept by a, when its line goes, doesn't accept the next ticket unasked", async () => {
    const view = await on([OUTSIDE, LATER], OUTSIDE);
    await become(view, [LATER]);
    press(view, "a");
    await cx.settle();
    expect(engine.sent).toEqual([]);
    expect(texts(draw(view)).join("\n")).toContain("press a again to accept DASH-4");
    press(view, "a");
    await cx.settle();
    expect(engine.sent).toEqual([accept("DASH-4")]);
  });

  test.each(["take-board-priority", "take-github-priority"])(
    "%s settles the ticket it was drawn for, with the values shown by now",
    async (button) => {
      const view = await on([CONFLICT, OUTSIDE], CONFLICT);
      const conflicts = [{ field: "priority", board: 1, github: 3 }];
      await become(view, [OUTSIDE, { ...CONFLICT, conflicts }]);
      expect(texts(draw(view)).join("\n")).toContain("GitHub: 3");
      click(draw(view), button, cx);
      await cx.settle();
      expect(engine.sent).toEqual([
        {
          method: "POST",
          path: "/v1/tickets/DASH-1/sync/resolve",
          body: { field: "priority", take: button.split("-")[1] },
        },
      ]);
    },
  );

  test("one at a time: while one is under way, the other lines offer nothing", async () => {
    const view = await on([OUTSIDE, CONFLICT], OUTSIDE);
    const { promise, resolve } = Promise.withResolvers<unknown>();
    engine.onWrite = () => promise;
    click(draw(view), "accept", cx);
    view.selected = 1;
    const other = having(draw(view), "id", "take-board-priority")[0];
    expect(argsOf(other as never, "on_click")).toBeUndefined();
    resolve({});
    await cx.settle();
    expect(texts(draw(view)).join("\n")).toContain("Accepted DASH-2");
    expect(engine.sent).toHaveLength(1);
  });
});
