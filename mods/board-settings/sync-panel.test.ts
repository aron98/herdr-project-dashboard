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

  test.each([
    ["a first request that failed", undefined],
    ["a project that isn't linked", { sync: UNLINKED }],
  ])("is asked for every 30 s after %s", async (_what, answer) => {
    engine.answers[SYNC] = answer;
    const view = await open();
    const panel = view.syncPanel;
    const at = Date.now();
    expect(await panel.poll(new Date(at + 29_000))).toBe(false);
    expect(await panel.poll(new Date(at + 31_000))).toBe(true);
    expect(await panel.poll(new Date(at + 32_000))).toBe(false);
    engine.answers[SYNC] = { sync: LINKED };
    expect(await panel.poll(new Date(at + 62_000))).toBe(true);
    expect(having(draw(view), "id", "sync-now")).toHaveLength(1);
  });

  describe("unsaved edits of its [sync] settings", () => {
    /** Linked, with an edit of Direction, which changed elsewhere too, and one of the name. */
    async function edited() {
      const dash = engine.answers["/v1/projects/dash"] as { settings: object };
      const settings = { ...dash.settings, sync: { repo: "example/dash" } };
      engine.answers["/v1/projects/dash"] = { ...dash, settings };
      const view = await open();
      view.setField("sync.direction", "export", cx);
      view.setField("name", "Dashboard", cx);
      const sync = { repo: "example/dash", direction: "import" };
      engine.answers["/v1/projects/dash"] = {
        ...dash,
        version: "v2",
        settings: { ...settings, sync },
      };
      await view.project.reload();
      view.sync();
      expect(view.editors["project:dash"].conflicts).toHaveLength(1);
      await cx.settle();
      engine.sent = [];
      return view;
    }
    /** Saving sends the name only. */
    async function expectDropped(view: Awaited<ReturnType<typeof open>>) {
      expect(view.editors["project:dash"].conflicts).toEqual([]);
      view.review(cx);
      await cx.settle();
      const patches = engine.sent.filter((s) => s.method === "PATCH").map((s) => s.body);
      expect(patches.length).toBeGreaterThan(0);
      for (const body of patches) expect(body).toMatchObject({ patch: { name: "Dashboard" } });
      expect(JSON.stringify(patches)).not.toContain("sync");
    }

    test("go with Unlink; the others stay", async () => {
      const view = await edited();
      // Typed, and not taken yet.
      view.startEdit("project:dash", { path: "sync.import", info: { type: "string" } }, "all", cx);
      click(draw(view), "sync-unlink", cx);
      // A status that can't be read doesn't keep them.
      engine.onWrite = () => {
        engine.answers[SYNC] = undefined;
        return {};
      };
      click(draw(view), "unlink-confirm", cx);
      await cx.settle();
      await expectDropped(view);
    });

    test("go when it is unlinked elsewhere, and stay when Unlink is refused", async () => {
      const view = await edited();
      click(draw(view), "sync-unlink", cx);
      engine.onWrite = () => {
        throw refusal("forbidden", "no");
      };
      click(draw(view), "unlink-confirm", cx);
      await cx.settle();
      await view.pollSync(new Date(), cx);
      expect(view.editors["project:dash"].draft.sync.direction).toBe("export");
      engine.onWrite = () => ({});
      engine.sent = [];
      engine.answers[SYNC] = { sync: UNLINKED };
      await view.pollSync(new Date(Date.now() + 31_000), cx);
      await expectDropped(view);
    });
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

describe("what changes between the question and the answer", () => {
  const WEB = "/v1/projects/web/sync";
  const OTHER = { ...LINKED, settings: { repo: "example/other", people: ["octo"] } };
  const asks = refusal("confirmation_required", "Confirm linking example/private: it. Send x", {
    settings: ["sync.people"],
    repo: "example/private",
    people: ["octo"],
  });
  type View = Awaited<ReturnType<typeof open>>;
  const has = (view: View, id: string) => having(draw(view), "id", id).length > 0;
  const said = (view: View) => texts(draw(view)).join("\n");
  const show = async (view: View, slug: string) => {
    view.open({ kind: "project", slug }, cx);
    await view.syncPanel.status.reload();
  };

  /** The next write's answer comes when the test gives it. */
  function held() {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    engine.onWrite = () => promise;
    return { resolve, reject };
  }

  beforeEach(() => {
    engine.answers["/v1/projects/web"] = engine.answers["/v1/projects/dash"];
    engine.answers[WEB] = { sync: UNLINKED };
    engine.answers[SYNC] = { sync: UNLINKED };
  });

  /** `dash` after a dry run of `example/private`. */
  async function checked() {
    const view = await open();
    typeInto(REPO, "example/private", cx);
    engine.onWrite = () => ({ would: WOULD });
    click(draw(view), "link-check", cx);
    await cx.settle();
    engine.sent = [];
    return view;
  }
  /** And after Link, which asks. */
  async function asking() {
    const view = await checked();
    engine.onWrite = () => {
      throw asks;
    };
    click(draw(view), "link", cx);
    await cx.settle();
    expect(has(view, "link-confirm")).toBe(true);
    engine.sent = [];
    return view;
  }
  async function unlinking() {
    engine.answers[SYNC] = { sync: LINKED };
    const view = await open();
    click(draw(view), "sync-unlink", cx);
    expect(has(view, "unlink-confirm")).toBe(true);
    return view;
  }

  /** Each changes something under a question: it goes, and its button, drawn before, sends nothing. */
  const drops: [string, () => Promise<View>, string, (view: View) => void | Promise<void>][] = [
    ["Link: the form", asking, "link-confirm", () => typeInto(REPO, "example/other", cx)],
    [
      "Link: linked elsewhere, then unlinked",
      asking,
      "link-confirm",
      async (view) => {
        for (const sync of [OTHER, UNLINKED]) {
          engine.answers[SYNC] = { sync };
          await view.syncPanel.status.reload();
          draw(view);
        }
      },
    ],
    [
      "Unlink: the repository",
      unlinking,
      "unlink-confirm",
      async (view) => {
        engine.answers[SYNC] = { sync: OTHER };
        await view.syncPanel.status.reload();
      },
    ],
  ];
  test.each(drops)("%s", async (_what, ask, button, change) => {
    const view = await ask();
    const before = draw(view);
    await change(view);
    click(before, button, cx);
    await cx.settle();
    expect(engine.sent).toEqual([]);
    expect(has(view, button)).toBe(false);
    if (button === "link-confirm") expect(offered(view, "link")).toBe(false);
  });

  test("Link: the form, while the link is under way", async () => {
    const view = await checked();
    const answer = held();
    click(draw(view), "link", cx);
    typeInto(REPO, "example/other", cx);
    answer.reject(asks);
    await cx.settle();
    expect(has(view, "link-confirm")).toBe(false);
    expect(offered(view, "link")).toBe(false);
    expect(engine.sent.map((s) => s.body)).toEqual([{ repo: "example/private", confirm: [] }]);
  });

  test("Dry run: the form, while it is under way", async () => {
    const view = await open();
    const answer = held();
    click(draw(view), "link-check", cx);
    typeInto(REPO, "example/other", cx);
    answer.resolve({ would: WOULD });
    await cx.settle();
    expect(has(view, "link-would")).toBe(false);
    expect(offered(view, "link")).toBe(false);
  });

  test.each(["link-check", "link"])("the fields are closed while %s is under way", async (id) => {
    const view = await checked();
    const answer = held();
    click(draw(view), id, cx);
    expect(has(view, "link-repo-closed")).toBe(true);
    expect(has(view, "link-import-all")).toBe(false);
    answer.reject(refusal("sync_unavailable", "no App"));
    await cx.settle();
    expect(has(view, "link-repo-closed")).toBe(false);
    expect(has(view, "link-import-all")).toBe(true);
  });

  test("Link: the project's own repository, which the empty form means", async () => {
    const view = await open();
    engine.onWrite = () => ({ would: WOULD });
    click(draw(view), "link-check", cx);
    await cx.settle();
    engine.onWrite = () => {
      throw asks;
    };
    click(draw(view), "link", cx);
    await cx.settle();
    click(draw(view), "link-confirm", cx);
    await cx.settle();
    // What the question named, whatever the project's repository is by now.
    expect(engine.sent.at(-1)?.body).toEqual({
      repo: "example/private",
      people: ["octo"],
      confirm: ["sync.people"],
    });
  });

  test("Link: another project is shown when the question comes", async () => {
    const view = await checked();
    const answer = held();
    click(draw(view), "link", cx);
    await show(view, "web");
    answer.reject(asks);
    await cx.settle();
    expect(has(view, "link-confirm")).toBe(false);
    expect(said(view)).not.toContain("example/private");
    await show(view, "dash");
    await cx.settle();
    click(draw(view), "link-confirm", cx);
    await cx.settle();
    expect(engine.sent.at(-1)).toEqual({
      method: "POST",
      path: `${SYNC}/link`,
      body: { repo: "example/private", people: ["octo"], confirm: ["sync.people"] },
    });
  });

  test.each([
    ["Sync now", "sync-now", "Syncing dash now."],
    ["Unlink", "unlink-confirm", "Unlinked dash"],
  ])("%s: another project is shown when it answers", async (_what, button, done) => {
    const view = await unlinking();
    if (button === "sync-now") click(draw(view), "unlink-keep", cx);
    engine.answers[WEB] = { sync: OTHER };
    const answer = held();
    click(draw(view), button, cx);
    await show(view, "web");
    expect(has(view, "unlink-confirm")).toBe(false);
    answer.resolve({});
    await cx.settle();
    expect(said(view)).not.toContain(done);
    expect(engine.sent.map((s) => s.path)).toEqual([
      `${SYNC}/${button === "sync-now" ? "now" : "unlink"}`,
    ]);
    await show(view, "dash");
    await cx.settle();
    expect(said(view)).toContain(done);
  });
});
