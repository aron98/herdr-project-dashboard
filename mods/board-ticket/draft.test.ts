import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIENT_CONFIG_DEFAULTS } from "@herdr-board/core";
import { type EngineServer, Store, startServer } from "@herdr-board/engine";
import { openProps } from "../board-inbox/inbox.js";
import { BoardApiError, BoardClient } from "../shared/board-client.js";
import type { Draft, DraftTicket } from "./draft.js";
import {
  acceptBody,
  acceptedText,
  acceptPath,
  checkedText,
  draftFromProps,
  draftGone,
  draftPath,
  draftProblems,
  draftProblemsAfterDrop,
  draftProblemsAfterEdit,
  draftViewAffects,
  draftViewState,
  setDraftField,
} from "./draft.js";

const TREE: DraftTicket[] = [
  {
    ref: "epic",
    type: "epic",
    title: "Pulse drawer",
    body: "The drawer.",
    children: [
      { ref: "layout", type: "task", title: "Drawer layout", body: "Rows." },
      {
        ref: "counts",
        type: "task",
        title: "Counts",
        body: "## Acceptance criteria\n\n- [ ] counts",
        depends_on: ["layout", "DASH-3"],
        checked: false,
      },
    ],
  },
  { ref: "docs", type: "task", title: "Docs", body: "", depends_on: ["counts", "ghost"] },
];

describe("props", () => {
  test("the draft id comes from props", () => {
    expect(draftFromProps({ draft: "2026-11-29-pulse" })).toBe("2026-11-29-pulse");
    expect(draftFromProps({ draft: "" })).toBeNull();
    expect(draftFromProps({ ticket: "DASH-1" })).toBeNull();
    expect(draftFromProps(null)).toBeNull();
  });

  test("the inbox opens a draft item in the draft view, a ticket item on its tab", () => {
    expect(openProps({ kind: "draft", ticket: null, draft: "d1" })).toEqual({ draft: "d1" });
    expect(openProps({ kind: "human_review", ticket: "DASH-4" })).toEqual({
      ticket: "DASH-4",
      tab: "review",
    });
    expect(openProps({ kind: "agent_blocked", ticket: null, run: "r1" } as never)).toBeNull();
  });
});

describe("the view", () => {
  test("a 404 means the draft is gone", () => {
    expect(draftGone(new BoardApiError(404, "not_found", "unknown draft: d1"))).toBe(true);
    expect(draftGone(new BoardApiError(0, "unreachable", "down"))).toBe(false);
  });

  test("the view shows a draft gone on a 404, even with the draft it loaded before", () => {
    const draft = { id: "d1", tickets: TREE } as Draft;
    const gone = new BoardApiError(404, "not_found", "unknown draft: d1");
    expect(draftViewState({ data: undefined, error: null }, "d1")).toEqual({ kind: "loading" });
    expect(draftViewState({ data: { draft }, error: null }, "d1")).toEqual({
      kind: "ready",
      draft,
    });
    expect(draftViewState({ data: { draft }, error: gone }, "d1")).toEqual({ kind: "gone" });
    expect(draftViewState({ data: undefined, error: gone }, "d1")).toEqual({ kind: "gone" });
    // Offline keeps showing the draft; with nothing loaded it says why.
    const down = new BoardApiError(0, "unreachable", "down");
    expect(draftViewState({ data: { draft }, error: down }, "d1")).toEqual({
      kind: "ready",
      draft,
    });
    expect(draftViewState({ data: undefined, error: down }, "d1")).toEqual({
      kind: "failed",
      message: "down",
    });
    expect(draftViewState({ data: { draft }, error: null }, "d2")).toEqual({ kind: "loading" });
  });

  test("reloads only on its own draft's changes", () => {
    const affects = draftViewAffects("d1");
    const at = "2026-11-29T16:00:00Z";
    expect(affects({ kind: "draft", project: "dash", id: "d1", seq: 1, at })).toBe(true);
    expect(affects({ kind: "draft", project: "dash", id: "d2", seq: 2, at })).toBe(false);
    expect(affects({ kind: "ticket", project: "dash", key: "DASH-1", seq: 3, at })).toBe(false);
  });
});

// ── Against the engine ────────────────────────────────────────────────────────

const FIXTURE = join(import.meta.dir, "../../test/fixtures/read-api");
const TOKEN = "draft-test-token-0123456789";

let root: string;
let store: Store;
let server: EngineServer;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "herdr-board-draft-"));
  await cp(FIXTURE, join(root, "data"), { recursive: true });
  store = await Store.open({ dataDir: join(root, "data"), commitInterval: 3_600_000 });
  server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0" });
  await writeFile(join(root, "token"), TOKEN);
  await writeFile(
    join(root, "client.toml"),
    `url = "${server.url.origin}"\ntoken_file = "~/token"\n`,
  );
  await store.createDraft(
    {
      id: "2026-12-01-pulse",
      project: "dash",
      run: "r_plan_9",
      prompt: "Break down the pulse",
      created: "2026-12-01T10:00:00Z",
      tickets: TREE,
    },
    "agent:r_plan_9",
  );
});

afterEach(async () => {
  await server.stop();
  await store.close();
  await rm(root, { recursive: true, force: true });
});

function person(): BoardClient {
  return new BoardClient(
    {
      readTextFile: async (path) => {
        const file = Bun.file(path);
        return (await file.exists()) ? file.text() : null;
      },
      home: () => root,
      fetch: (url, options) => fetch(url, options),
      connectWebSocket: () => Promise.reject(new Error("not used")),
    },
    { defaults: CLIENT_CONFIG_DEFAULTS, configPath: join(root, "client.toml") },
  );
}

type Accepted = {
  tickets: { key: string; title: string; status: string; depends_on?: string[] }[];
};

describe("after a refused Accept", () => {
  test("editing a field drops that field's problems of that ticket only", () => {
    const problems = new Map([
      ["counts", ["title: required", "depends_on: unknown ref nope", "too deep"]],
      ["layout", ["title: required"]],
    ]);
    const after = draftProblemsAfterEdit(problems, "counts", "title");
    expect(after.get("counts")).toEqual(["depends_on: unknown ref nope", "too deep"]);
    expect(after.get("layout")).toEqual(["title: required"]);
    // The map given isn't changed.
    expect(problems.get("counts")).toHaveLength(3);
    const cleared = draftProblemsAfterEdit(
      new Map([["layout", ["title: required"]]]),
      "layout",
      "title",
    );
    expect(cleared.has("layout")).toBe(false);
    expect(draftProblemsAfterEdit(problems, "other", "body")).toEqual(problems);
  });

  test("the problems draftProblems puts on a field are the ones an edit of it drops", () => {
    const error = new BoardApiError(400, "invalid_draft", "the draft is invalid", {
      problems: [{ field: "tickets.0.children.0.title", message: "required" }],
    });
    const { byRef } = draftProblems(error, TREE);
    expect(draftProblemsAfterEdit(byRef, "layout", "title").size).toBe(0);
  });
});

test("dropping a permission set drops the sets' problems of that ticket only", () => {
  const problems = new Map([
    ["a", ["permissions: unknown permission set", "title: too long"]],
    ["b", ["permissions: unknown permission set"]],
  ]);
  const after = draftProblemsAfterDrop(problems, "a");
  expect([...after]).toEqual([
    ["a", ["title: too long"]],
    ["b", ["permissions: unknown permission set"]],
  ]);
  expect(draftProblemsAfterDrop(after, "b").has("b")).toBe(false);
});

describe("the header's count", () => {
  const draft = { id: "d", tickets: TREE } as unknown as Draft;
  test("shown while the draft is there; not once it is gone or finished", () => {
    expect(checkedText({ kind: "ready", draft }, TREE, false)).toBe("3 of 4 checked");
    expect(checkedText({ kind: "gone" }, TREE, false)).toBeNull();
    expect(checkedText({ kind: "ready", draft }, TREE, true)).toBeNull();
    expect(checkedText({ kind: "loading" }, null, false)).toBeNull();
  });
});

describe("the draft view against the engine", () => {
  const ID = "2026-12-01-pulse";

  test("Accept sends the edited tree: checked tickets, edited titles and dependencies", async () => {
    const client = person();
    const { draft } = (await client.request("GET", draftPath(ID))) as { draft: Draft };
    let tickets = draft.tickets;
    tickets = setDraftField(tickets, "layout", "title", "Drawer rows");
    tickets = setDraftField(tickets, "docs", "depends_on", "layout");
    tickets = setDraftField(tickets, "docs", "body", "## Acceptance criteria\n\n- [ ] written");
    const answer = (await client.request(
      "POST",
      acceptPath(ID),
      acceptBody(draft.tickets, tickets),
    )) as Accepted;
    expect(answer.tickets.map((t) => t.title)).toEqual(["Pulse drawer", "Drawer rows", "Docs"]);
    const byTitle = new Map(answer.tickets.map((t) => [t.title, t]));
    expect(byTitle.get("Docs")?.depends_on).toEqual([byTitle.get("Drawer rows")?.key as string]);
    expect(acceptedText(answer)).toMatch(/^Created DASH-\d+, DASH-\d+ and DASH-\d+ in /);
    expect(store.draft(ID)).toBeUndefined();
  });

  test("a refused accept puts the problems on the ticket and keeps the draft", async () => {
    const client = person();
    const tickets = setDraftField(TREE, "docs", "depends_on", "DASH-999");
    let error: unknown;
    try {
      await client.request("POST", acceptPath(ID), acceptBody(TREE, tickets));
    } catch (e) {
      error = e;
    }
    const problems = draftProblems(error, tickets);
    expect(problems.byRef.get("docs")?.join()).toContain("DASH-999");
    expect(store.draft(ID)).toBeDefined();
  });

  test("Discard deletes the draft, and the view then finds it gone", async () => {
    const client = person();
    const view = client.resource<{ draft: Draft }>(draftPath(ID), {
      affects: draftViewAffects(ID),
    });
    await view.reload();
    expect(draftViewState(view, ID).kind).toBe("ready");
    await client.request("DELETE", draftPath(ID));
    expect(store.draft(ID)).toBeUndefined();
    await view.reload();
    // The resource keeps the draft it loaded while a reload fails …
    expect(view.data?.draft.id).toBe(ID);
    // … but the view shows it gone.
    expect(draftViewState(view, ID)).toEqual({ kind: "gone" });
  });

  test("a draft accepted elsewhere reads as gone in an open view", async () => {
    const view = person().resource<{ draft: Draft }>(draftPath(ID), {
      affects: draftViewAffects(ID),
    });
    await view.reload();
    expect(draftViewState(view, ID).kind).toBe("ready");
    await person().request("POST", acceptPath(ID));
    await view.reload();
    expect(draftViewState(view, ID)).toEqual({ kind: "gone" });
  });
});
