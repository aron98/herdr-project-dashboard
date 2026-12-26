/** The Issue sync of a project's settings (§3.1, §14), clicked through in the fake app. */
import { beforeEach, describe, expect, test } from "bun:test";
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

const SYNC = "/v1/projects/dash/sync";
const REPO = "example/dash; empty for the project's own on GitHub";
const LINKED = {
  linked: true,
  settings: { repo: "example/dash", people: ["octo"] },
  state: "idle",
  progress: null,
  last_poll: "2026-12-16T10:00:00Z",
  next_poll: null,
  tickets: 4,
  conflicts: 1,
  refused: [],
};
const UNLINKED = { ...LINKED, linked: false, settings: undefined, tickets: 0, conflicts: 0 };
const WOULD = {
  import: 2,
  export: 3,
  match: 1,
  refused: [],
  left: [],
  github_only: [],
  outside: [],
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
    [SYNC]: { sync: LINKED },
  });
  cx = new LiveCx();
});

/** Whether a button takes a click. */
const offered = (view: Parameters<typeof draw>[0], id: string) =>
  having(draw(view), "id", id).some((el) => argsOf(el, "on_click") !== undefined);

async function open(props: Record<string, unknown> = {}) {
  const view = await openView("board-settings", { project: "dash", ...props }, engine);
  view.sync();
  return view;
}

describe("a linked project", () => {
  test("shows the link and its status, last error and refused items", async () => {
    engine.answers[SYNC] = {
      sync: {
        ...LINKED,
        state: "failing",
        error: "GitHub said 502",
        refused: [{ ticket: "DASH-1", issues: [4, 9], reason: "two issues name it" }],
      },
    };
    const root = draw(await open());
    const said = texts(root).join("\n");
    for (const text of ["example/dash", "GitHub said 502", "two issues name it"]) {
      expect(said).toContain(text);
    }
    click(root, "sync-repo-link", cx);
    expect(cx.opened).toEqual(["https://github.com/example/dash/issues"]);
  });

  test("Sync now syncs; a refusal says why", async () => {
    const view = await open();
    click(draw(view), "sync-now", cx);
    await cx.settle();
    expect(engine.sent).toEqual([{ method: "POST", path: `${SYNC}/now`, body: undefined }]);
    expect(texts(draw(view))).toContain("Syncing dash now.");
    engine.onWrite = () => {
      throw refusal("github_failed", "GitHub is down");
    };
    click(draw(view), "sync-now", cx);
    await cx.settle();
    expect(texts(draw(view))).toContain("Not synced: GitHub is down");
  });

  test("Unlink asks first; unlinked, the page offers the link", async () => {
    const view = await open();
    click(draw(view), "sync-unlink", cx);
    expect(engine.sent).toEqual([]);
    click(draw(view), "unlink-keep", cx);
    expect(having(draw(view), "id", "unlink-confirm")).toEqual([]);
    click(draw(view), "sync-unlink", cx);
    engine.onWrite = () => {
      engine.answers[SYNC] = { sync: UNLINKED };
      return {};
    };
    click(draw(view), "unlink-confirm", cx);
    await cx.settle();
    expect(engine.sent.map((s) => s.path)).toEqual([`${SYNC}/unlink`]);
    expect(having(draw(view), "id", "link-check")).toHaveLength(1);
  });

  test("is asked for again every 30 s, and every 3 s while syncing", async () => {
    const view = await open();
    const at = view.syncPanel.status.loadedAt.getTime();
    expect(await view.syncPanel.poll(new Date(at + 29_000))).toBe(false);
    engine.answers[SYNC] = { sync: { ...LINKED, state: "syncing" } };
    expect(await view.syncPanel.poll(new Date(at + 31_000))).toBe(true);
    const again = at + 31_000;
    expect(await view.syncPanel.poll(new Date(again + 2_000))).toBe(false);
    expect(await view.syncPanel.poll(new Date(again + 3_500))).toBe(true);
  });

  test("a failed poll is one too, and polls never overlap", async () => {
    const view = await open();
    const panel = view.syncPanel;
    const at = panel.status.loadedAt.getTime();
    let asked = 0;
    let answer = Promise.reject<unknown>(refusal("unreachable", "no answer"));
    view.client.get = () => {
      asked++;
      return answer;
    };
    for (let s = 31; s <= 60; s++) await panel.poll(new Date(at + s * 1000));
    expect(asked).toBe(1);
    const slow = Promise.withResolvers<unknown>();
    answer = slow.promise;
    const polls = [61, 95, 130].map((s) => panel.poll(new Date(at + s * 1000)));
    expect(asked).toBe(2);
    slow.resolve({ sync: LINKED });
    expect(await Promise.all(polls)).toEqual([true, false, false]);
  });

  test('opened with section "sync", the page starts with it', async () => {
    const order = async (props: Record<string, unknown>) => {
      const all = texts(draw(await open(props)));
      return all.indexOf("Issue sync") < all.indexOf("General");
    };
    expect(await order({ section: "sync" })).toBe(true);
    expect(await order({})).toBe(false);
  });
});

describe("linking", () => {
  beforeEach(() => {
    engine.answers[SYNC] = { sync: UNLINKED };
  });

  test("a dry run, then the link with what it asks to confirm", async () => {
    const view = await open();
    expect(offered(view, "link")).toBe(false);
    typeInto(REPO, "example/board", cx);
    expect(view.unsaved()).toBe(true);
    click(draw(view), "link-direction-export", cx);
    engine.onWrite = () => ({ would: WOULD });
    click(draw(view), "link-check", cx);
    await cx.settle();
    const body = { repo: "example/board", direction: "export" };
    expect(engine.sent).toEqual([
      { method: "POST", path: `${SYNC}/link`, body: { ...body, dry_run: true } },
    ]);
    expect(texts(draw(view)).join("\n")).toContain("Would import 2 issue(s), export 3 ticket(s)");

    engine.onWrite = ({ body }) => {
      if ((body as { confirm: string[] }).confirm.length === 0) {
        throw refusal("confirmation_required", "confirm it", {
          settings: ["sync.people"],
          why: ["octo may change tickets from GitHub"],
        });
      }
      engine.answers[SYNC] = { sync: { ...LINKED, state: "linking" } };
      return engine.answers[SYNC];
    };
    click(draw(view), "link", cx);
    await cx.settle();
    click(draw(view), "link-confirm", cx);
    await cx.settle();
    expect(engine.sent.slice(1).map((s) => s.body)).toEqual([
      { ...body, confirm: [] },
      { ...body, confirm: ["sync.people"] },
    ]);
    expect(having(draw(view), "id", "sync-now")).toHaveLength(1);
    expect(view.unsaved()).toBe(false);
  });

  test("another edit needs another dry run", async () => {
    const view = await open();
    engine.onWrite = () => ({ would: WOULD });
    click(draw(view), "link-check", cx);
    await cx.settle();
    expect(having(draw(view), "id", "link-would")).toHaveLength(1);
    click(draw(view), "link-import-all", cx);
    expect(having(draw(view), "id", "link-would")).toEqual([]);
    expect(offered(view, "link")).toBe(false);
  });

  test("a refused dry run says why, and nothing is linked", async () => {
    const view = await open();
    engine.onWrite = () => {
      throw refusal("sync_unavailable", "the App can't write issues there");
    };
    click(draw(view), "link-check", cx);
    await cx.settle();
    expect(texts(draw(view)).join("\n")).toContain("the App can't write issues there");
    expect(offered(view, "link")).toBe(false);
  });
});
