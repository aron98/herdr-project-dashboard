import { describe, expect, test } from "bun:test";
import { DEFAULT_WORKFLOW } from "../workflow/default.ts";
import {
  type ChangedBy,
  changedBy,
  decideField,
  type FieldChange,
  mergeSet,
  readPriority,
  readRisk,
  readType,
  sameField,
  statusFromIssue,
  type TypedTicket,
  typesForLink,
} from "./compare.ts";

const person: ChangedBy = { who: "person", login: "octo" };
const other: ChangedBy = { who: "other", login: "eve" };
const board: ChangedBy = { who: "board" };

function decide(change: Partial<FieldChange>) {
  return decideField({
    board: false,
    github: false,
    same: false,
    by: person,
    waiting: false,
    exportOnly: false,
    ...change,
  });
}

describe("what a field's changes lead to (§14.5)", () => {
  test("a change on one side goes to the other", () => {
    expect(decide({}).action).toBe("none");
    expect(decide({ board: true }).action).toBe("push");
    expect(decide({ github: true }).action).toBe("take");
    expect(decide({ board: true, github: true, same: true }).action).toBe("agree");
    expect(decide({ board: true, github: true }).action).toBe("conflict");
  });

  test("someone else's change is put back and never conflicts", () => {
    expect(decide({ github: true, by: other })).toEqual({ action: "restore", refused: true });
    expect(decide({ github: true, board: true, by: other })).toEqual({
      action: "push",
      refused: true,
    });
    // The board's own write is no one's change.
    expect(decide({ github: true, by: board })).toEqual({ action: "push", refused: false });
  });

  test("a waiting field waits for the choice, or for the sides to match", () => {
    expect(decide({ waiting: true }).action).toBe("none");
    expect(decide({ waiting: true, board: true }).action).toBe("none");
    expect(decide({ waiting: true, same: true }).action).toBe("agree");
    expect(decide({ waiting: true, choice: "board" }).action).toBe("push");
    expect(decide({ waiting: true, choice: "github" }).action).toBe("take");
    // A value someone else wrote meanwhile isn't what was chosen: the earlier one is taken.
    expect(decide({ waiting: true, choice: "github", github: true, by: other })).toEqual({
      action: "take",
      refused: true,
    });
    expect(decide({ waiting: true, github: true, by: other })).toEqual({
      action: "restore",
      refused: true,
    });
  });

  test("under export GitHub's changes are written over without a word", () => {
    expect(decide({ exportOnly: true, github: true, by: other })).toEqual({
      action: "restore",
      refused: false,
    });
    expect(decide({ exportOnly: true, github: true, board: true }).action).toBe("push");
    expect(decide({ exportOnly: true, waiting: true }).action).toBe("push");
  });
});

test("a change of several events is someone else's as soon as one of them is", () => {
  const app = (l: string | null) => l === "board-app";
  const ours = (l: string | null) => l === "octo";
  expect(changedBy([], app, ours)).toEqual({ who: "other", login: null });
  expect(changedBy(["board-app"], app, ours)).toEqual({ who: "board" });
  expect(changedBy(["octo", "board-app"], app, ours)).toEqual(person);
  expect(changedBy(["octo", "eve", "octo"], app, ours)).toEqual(other);
  expect(changedBy(["octo", null], app, ours)).toEqual({ who: "other", login: null });
});

describe("labels as a set (§14.5)", () => {
  const by = (who: Record<string, ChangedBy>) => (item: string) => who[item] ?? person;

  test("changes on both sides are both kept", () => {
    const merge = mergeSet({
      boardWas: ["a", "b", "c"],
      board: ["a", "c", "mine"],
      githubWas: ["a", "b", "c"],
      github: ["a", "b", "theirs"],
      by: by({}),
      exportOnly: false,
    });
    expect(merge.add).toEqual(["theirs"]);
    expect(merge.remove).toEqual(["c"]);
    expect(merge.issue.sort()).toEqual(["a", "mine", "theirs"]);
    expect(merge.refused).toEqual([]);
  });

  test("someone else's are put back; labels left on GitHub stay", () => {
    const merge = mergeSet({
      boardWas: ["a"],
      board: ["a", "new"],
      githubWas: ["a", "left"],
      github: ["left", "spam"],
      by: by({ a: other, spam: other }),
      exportOnly: false,
    });
    expect(merge.issue.sort()).toEqual(["a", "left", "new"]);
    expect(merge.agreed.sort()).toEqual(["a", "left"]);
    expect(merge.add).toEqual([]);
    expect(merge.remove).toEqual([]);
    expect(merge.refused).toEqual([
      { item: "spam", added: true, login: "eve" },
      { item: "a", added: false, login: "eve" },
    ]);
  });
});

describe("values from GitHub (§14.3)", () => {
  test("types, priorities and risks", () => {
    expect(readType(["Bug", "type:story"])).toEqual({ ok: true, value: "bug" });
    expect(readType(["Feature", "type:story"])).toEqual({ ok: true, value: "story" });
    expect(readType([])).toEqual({ ok: true, value: null });
    expect(readType(["type:story", "type:task"]).ok).toBe(false);
    expect(readPriority([])).toEqual({ ok: true, value: 3 });
    expect(readPriority(["priority:9"]).ok).toBe(false);
    expect(readPriority(["priority:1", "priority:2"]).ok).toBe(false);
    expect(readRisk(["risk:high"])).toEqual({ ok: true, value: "high" });
    expect(readRisk(["risk:huge"]).ok).toBe(false);
  });

  test("values that say the same are the same", () => {
    expect(sameField("priority", [], ["priority:3"])).toBe(true);
    expect(sameField("type", ["Task"], ["type:task"])).toBe(true);
    expect(sameField("type", [], ["type:task"])).toBe(false);
    expect(sameField("body", "a\r\nb", "a\nb\n\n")).toBe(true);
    expect(sameField("body", "## Comments\n", "\\## Comments\n")).toBe(true);
    expect(sameField("title", "One", "Two")).toBe(false);
  });

  test("closing, reopening and a changed label name a state", () => {
    const to = (was: string[], now: string[]) => {
      const read = statusFromIssue(was, now, DEFAULT_WORKFLOW);
      return read.ok ? read.value : read.reason;
    };
    expect(to(["open", "status:todo"], ["closed:completed", "status:todo"])).toBe("done");
    expect(to(["open", "status:todo"], ["closed:not_planned", "status:todo"])).toBe("cancelled");
    expect(to(["closed:completed", "status:done"], ["open", "status:done"])).toBe("triage");
    expect(to(["closed:completed", "status:done"], ["open", "status:refined"])).toBe("refined");
    expect(to(["open", "status:todo"], ["open", "status:refined"])).toBe("refined");
    expect(to(["open", "project:To do"], ["open", "project:in progress"])).toBe("in_progress");
    expect(to(["open", "status:todo"], ["open", "status:nowhere"])).toContain("isn't a state");
    expect(to(["open", "status:todo"], ["open"])).toContain("no state");
    expect(to(["open", "status:todo"], ["open", "status:todo", "status:done"])).toContain("two");
  });
});

describe("types of untyped parents, later on (§14.3)", () => {
  const map = (...tickets: TypedTicket[]) => new Map(tickets.map((t) => [t.key, t]));
  const t = (
    key: string,
    type: TypedTicket["type"],
    parent: string | null = null,
    untyped = false,
  ): TypedTicket => ({ key, type, parent, untyped });

  test("an untyped parent takes the lowest type, and so do its own in turn", () => {
    expect(typesForLink(map(t("A", "task"), t("B", "task", null, true)), "A", "B")).toEqual({
      ok: true,
      types: [["B", "story"]],
    });
    const chain = map(t("A", "task"), t("B", "task", "C", true), t("C", "story", null, true));
    expect(typesForLink(chain, "A", "B")).toEqual({
      ok: true,
      types: [
        ["C", "epic"],
        ["B", "story"],
      ],
    });
  });

  test("not when a ticket would become invalid", () => {
    const typed = map(t("A", "story"), t("B", "story"));
    expect(typesForLink(typed, "A", "B")).toEqual({
      ok: false,
      reason: "a story can't be a sub-issue of a story",
    });
    const deep = map(
      t("X", "task"),
      t("A", "task", "B", true),
      t("B", "story", "C", true),
      t("C", "epic", null, true),
    );
    expect(typesForLink(deep, "X", "A").ok).toBe(false);
  });

  test("a parent already able to hold it stays as it is, and a cycle is refused", () => {
    expect(typesForLink(map(t("A", "task"), t("B", "story")), "A", "B")).toEqual({
      ok: true,
      types: [],
    });
    const loop = map(t("A", "story", null, true), t("B", "task", "A", true));
    expect(typesForLink(loop, "A", "B").ok).toBe(false);
  });
});
