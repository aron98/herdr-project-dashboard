import { describe, expect, test } from "bun:test";
import type { DraftTicket } from "../model/draft.ts";
import {
  acceptBody,
  acceptedText,
  acceptPath,
  checkedCount,
  dependencyNames,
  draftEdited,
  draftFieldText,
  draftPath,
  draftProblems,
  draftRows,
  dropDraftSet,
  isChecked,
  parseRefs,
  problemTicket,
  setAllChecked,
  setDraftField,
  toggleChecked,
} from "./draft.ts";

/** An error as the engine client throws it (`BoardApiError`): a status, a code, a message and details. */
function apiError(status: number, code: string, message: string, details: unknown): Error {
  return Object.assign(new Error(message), { status, code, details });
}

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

describe("paths", () => {
  test("the paths are the draft endpoints (§13.3)", () => {
    expect(draftPath("a b")).toBe("/v1/drafts/a%20b");
    expect(acceptPath("d1")).toBe("/v1/drafts/d1/accept");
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

test("a permission set dropped is gone from its ticket only (§7.12)", () => {
  const asks = [
    { set: "mail", reason: "to send" },
    { set: "push", reason: "to release" },
  ];
  const tree: DraftTicket[] = [
    { ref: "a", type: "task", title: "A", body: "", permissions: asks },
    { ref: "b", type: "task", title: "B", body: "", permissions: asks },
  ];
  const one = dropDraftSet(tree, "a", "mail");
  expect(one.map((t) => t.permissions?.map((p) => p.set))).toEqual([["push"], ["mail", "push"]]);
  expect(draftEdited(tree, one)).toBe(true);
  expect(dropDraftSet(one, "a", "push")[0]).not.toHaveProperty("permissions");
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
    const error = apiError(400, "invalid_draft", "the draft is invalid", {
      problems: [{ field: "tickets", message: "no ticket is checked" }],
    });
    const problems = draftProblems(error, tree);
    expect(problems.byRef.size).toBe(0);
    expect(problems.message).toBe("the draft is invalid: no ticket is checked");
  });

  test("puts the engine's problems on their tickets", () => {
    const error = apiError(400, "invalid_draft", "the draft is invalid", {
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
});
