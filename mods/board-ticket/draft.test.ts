import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIENT_CONFIG_DEFAULTS } from "@herdr-board/core";
import { type EngineServer, Store, startServer } from "@herdr-board/engine";
import { openProps } from "../board-inbox/inbox.js";
import { BoardApiError, BoardClient } from "../shared/board-client.js";
import type { Draft, DraftTicket } from "../shared/contract.js";
import {
  acceptBody,
  acceptedText,
  acceptPath,
  checkedCount,
  dependencyNames,
  draftEdited,
  draftFieldText,
  draftFromProps,
  draftGone,
  draftPath,
  draftProblems,
  draftRows,
  draftViewAffects,
  draftViewState,
  isChecked,
  parseRefs,
  problemTicket,
  setAllChecked,
  setDraftField,
  toggleChecked,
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

describe("props and paths", () => {
  test("the draft id comes from props", () => {
    expect(draftFromProps({ draft: "2026-11-29-pulse" })).toBe("2026-11-29-pulse");
    expect(draftFromProps({ draft: "" })).toBeNull();
    expect(draftFromProps({ ticket: "DASH-1" })).toBeNull();
    expect(draftFromProps(null)).toBeNull();
  });

  test("the paths are the draft endpoints (§13.3)", () => {
    expect(draftPath("a b")).toBe("/v1/drafts/a%20b");
    expect(acceptPath("d1")).toBe("/v1/drafts/d1/accept");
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

describe("the checkbox tree", () => {
  test("lists parents before children, with their depth", () => {
    expect(draftRows(TREE).map((r) => [r.ref, r.depth, r.parent])).toEqual([
      ["epic", 0, null],
      ["layout", 1, "epic"],
      ["counts", 1, "epic"],
      ["docs", 0, null],
    ]);
  });

  test("a ticket is checked unless it says otherwise", () => {
    expect(checkedCount(TREE)).toEqual({ checked: 3, total: 4 });
    const toggled = toggleChecked(TREE, "counts");
    expect(checkedCount(toggled)).toEqual({ checked: 4, total: 4 });
    // The parent's box leaves the children's alone (§9.1: they go under the
    // nearest checked ancestor).
    const parentOff = toggleChecked(TREE, "epic");
    expect(draftRows(parentOff).map((r) => isChecked(r.ticket))).toEqual([
      false,
      true,
      false,
      true,
    ]);
    expect(checkedCount(setAllChecked(TREE, false)).checked).toBe(0);
    expect(checkedCount(setAllChecked(TREE, true)).checked).toBe(4);
  });

  test("edits change one ticket and keep the tree", () => {
    const edited = setDraftField(TREE, "layout", "title", "Drawer rows");
    expect(draftRows(edited)[1]?.ticket.title).toBe("Drawer rows");
    expect(draftRows(TREE)[1]?.ticket.title).toBe("Drawer layout");
    const body = setDraftField(edited, "docs", "body", "Write it up.");
    expect(draftRows(body)[3]?.ticket.body).toBe("Write it up.");
  });

  test("dependencies are typed as refs and keys, and can be added or removed", () => {
    expect(parseRefs(" layout, DASH-3  layout\n")).toEqual(["layout", "DASH-3"]);
    const counts = (tree: DraftTicket[]) => draftRows(tree)[2]?.ticket as DraftTicket;
    expect(draftFieldText(counts(TREE), "depends_on")).toBe("layout DASH-3");
    const added = setDraftField(TREE, "counts", "depends_on", "layout DASH-3 DASH-5");
    expect(counts(added).depends_on).toEqual(["layout", "DASH-3", "DASH-5"]);
    const removed = setDraftField(TREE, "counts", "depends_on", "  ");
    expect("depends_on" in counts(removed)).toBe(false);
  });

  test("dependencies read as titles, keys or unknown refs", () => {
    const docs = draftRows(TREE)[3]?.ticket as DraftTicket;
    expect(dependencyNames(TREE, docs)).toEqual(["Counts (unchecked)", "ghost (unknown)"]);
    const counts = draftRows(TREE)[2]?.ticket as DraftTicket;
    expect(dependencyNames(TREE, counts)).toEqual(["Drawer layout", "DASH-3"]);
  });

  test("an edit undone, or a box checked again, is no edit", () => {
    expect(draftEdited(TREE, TREE)).toBe(false);
    const toggled = toggleChecked(toggleChecked(TREE, "layout"), "layout");
    expect(draftEdited(TREE, toggled)).toBe(false);
    expect(acceptBody(TREE, toggled)).toBeUndefined();
    const edited = setDraftField(TREE, "docs", "title", "Docs!");
    expect(draftEdited(TREE, edited)).toBe(true);
    expect(acceptBody(TREE, edited)).toEqual({ tickets: edited });
  });
});

describe("accept's answer and problems", () => {
  test("says which tickets were created", () => {
    expect(acceptedText({ tickets: [{ key: "DASH-12", status: "todo" }] })).toBe(
      "Created DASH-12 in todo",
    );
    expect(
      acceptedText({
        tickets: [
          { key: "DASH-12", status: "todo" },
          { key: "DASH-13", status: "todo" },
          { key: "DASH-14", status: "todo" },
        ],
      }),
    ).toBe("Created DASH-12, DASH-13 and DASH-14 in todo");
    expect(acceptedText(undefined)).toBe("Accepted");
  });

  test("finds the ticket a problem names, by ref or by path", () => {
    expect(problemTicket(TREE, "counts.depends_on")).toEqual({ ref: "counts", rest: "depends_on" });
    expect(problemTicket(TREE, "tickets.0.children.1.title")).toEqual({
      ref: "counts",
      rest: "title",
    });
    expect(problemTicket(TREE, "tickets.1")).toEqual({ ref: "docs", rest: "" });
    expect(problemTicket(TREE, "tickets.7.title")).toBeNull();
    expect(problemTicket(TREE, "tickets")).toBeNull();
  });

  test("a problem with the tickets as a whole names no ticket, even one with ref `tickets`", () => {
    const tree: DraftTicket[] = [{ ref: "tickets", type: "task", title: "Odd", body: "" }];
    expect(problemTicket(tree, "tickets")).toBeNull();
    expect(problemTicket(tree, "tickets.0.title")).toEqual({ ref: "tickets", rest: "title" });
    const error = new BoardApiError(400, "invalid_draft", "the draft is invalid", {
      problems: [{ field: "tickets", message: "no ticket is checked" }],
    });
    const problems = draftProblems(error, tree);
    expect(problems.byRef.size).toBe(0);
    expect(problems.message).toBe("the draft is invalid: no ticket is checked");
  });

  test("puts the engine's problems on their tickets", () => {
    const error = new BoardApiError(400, "invalid_draft", "the draft is invalid", {
      problems: [
        { field: "docs.depends_on", message: "no ticket DASH-99 in the project" },
        { field: "tickets.0.children.0.title", message: "can't be blank" },
        { field: "tickets", message: "no ticket is checked" },
      ],
    });
    const problems = draftProblems(error, TREE);
    expect(problems.byRef.get("docs")).toEqual(["depends_on: no ticket DASH-99 in the project"]);
    expect(problems.byRef.get("layout")).toEqual(["title: can't be blank"]);
    expect(problems.message).toBe("the draft is invalid: no ticket is checked");
    expect(draftProblems(new Error("offline"), TREE).message).toBe("offline");
  });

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
