import { describe, expect, test } from "bun:test";
import { RunSchema } from "./run.ts";

const working = {
  id: "r_01JDX",
  kind: "implement",
  project: "dash",
  ticket: "DASH-42",
  profile: "implementer",
  node: "gpu-box",
  terminal: "gpu-box/t7",
  worktree: "~/.herdr-board/worktrees/dash/DASH-42",
  branch: "board/DASH-42",
  state: "working",
  started_at: "2026-11-29T17:00:00Z",
  ended_at: null,
};

function messages(value: unknown) {
  const result = RunSchema.safeParse(value);
  return result.success ? [] : result.error.issues.map((i) => i.message);
}

describe("run", () => {
  test("accepts a working run, a starting run and a planning run", () => {
    expect(messages(working)).toEqual([]);
    expect(messages({ ...working, state: "starting", terminal: null })).toEqual([]);
    expect(
      messages({
        ...working,
        kind: "plan",
        profile: "planner",
        ticket: null,
        worktree: null,
        branch: null,
      }),
    ).toEqual([]);
  });

  test.each(["submitted", "failed", "stopped", "cancelled"])("a %s run has ended", (state) => {
    expect(messages({ ...working, state })).toEqual([`a ${state} run has ended`]);
  });

  test("accepts a finished run", () => {
    const ended = { ...working, state: "submitted", ended_at: "2026-11-29T17:40:00Z" };
    expect(messages(ended)).toEqual([]);
    expect(
      messages({ ...working, state: "failed", terminal: null, ended_at: "2026-11-29T17:00:01Z" }),
    ).toEqual([]);
  });

  test.each([
    ["kind", "build"],
    ["state", "done"],
    ["ticket", "dash-42"],
    ["started_at", "now"],
  ])("rejects %s = %j", (field, value) => {
    expect(RunSchema.safeParse({ ...working, [field]: value }).success).toBe(false);
  });

  test("implementation and review runs belong to a ticket", () => {
    expect(messages({ ...working, ticket: null })).toEqual(["a implement run belongs to a ticket"]);
    expect(messages({ ...working, kind: "review", ticket: null })).toEqual([
      "a review run belongs to a ticket",
    ]);
  });

  test("an unfinished run has not ended", () => {
    expect(messages({ ...working, ended_at: "2026-11-29T18:00:00Z" })).toEqual([
      "a working run hasn't ended",
    ]);
  });

  test("a run that got as far as working has a terminal", () => {
    expect(messages({ ...working, terminal: null })).toEqual(["a started run has a terminal"]);
  });

  test("a run ends after it starts", () => {
    expect(messages({ ...working, state: "stopped", ended_at: "2026-11-29T16:00:00Z" })).toEqual([
      "a run ends after it starts",
    ]);
  });
});
