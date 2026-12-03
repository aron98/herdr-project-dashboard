import { describe, expect, test } from "bun:test";
import { DISMISSIBLE_INBOX_KINDS, INBOX_KINDS } from "../model/inbox.ts";
import type { Workflow } from "../model/workflow.ts";
import { DEFAULT_WORKFLOW } from "./default.ts";
import { checkChosenMoves, firstTodoState, remapTickets } from "./remap.ts";

describe("remapTickets", () => {
  test("leaves tickets in existing states alone", () => {
    const tickets = DEFAULT_WORKFLOW.states.map((s, i) => ({ key: `DASH-${i}`, status: s.id }));
    expect(remapTickets(tickets, DEFAULT_WORKFLOW)).toEqual([]);
  });

  test("moves tickets in removed states to the first todo state, with a reason", () => {
    const tickets = [
      { key: "DASH-1", status: "todo" },
      { key: "DASH-2", status: "blocked" },
      { key: "DASH-3", status: "qa" },
    ];
    expect(remapTickets(tickets, DEFAULT_WORKFLOW)).toEqual([
      {
        kind: "state_removed",
        key: "DASH-2",
        from: "blocked",
        to: "triage",
        reason: "state blocked no longer exists in the workflow; moved to triage",
      },
      {
        kind: "state_removed",
        key: "DASH-3",
        from: "qa",
        to: "triage",
        reason: "state qa no longer exists in the workflow; moved to triage",
      },
    ]);
  });

  test("the move's kind is a dismissible inbox kind", () => {
    const [move] = remapTickets([{ key: "A-1", status: "gone" }], DEFAULT_WORKFLOW);
    if (!move) throw new Error("expected a move");
    expect(INBOX_KINDS).toContain(move.kind);
    expect(DISMISSIBLE_INBOX_KINDS).toContain(move.kind);
  });

  test("the first todo state is the first in workflow order, not the first state", () => {
    const wf: Pick<Workflow, "states"> = {
      states: [
        { id: "doing", name: "Doing", category: "active" },
        { id: "backlog", name: "Backlog", category: "todo" },
        { id: "ready", name: "Ready", category: "todo" },
      ],
    };
    expect(firstTodoState(wf)?.id).toBe("backlog");
    expect(remapTickets([{ key: "A-1", status: "gone" }], wf)[0]?.to).toBe("backlog");
  });

  test("throws without a todo state, which validation rules out", () => {
    const wf: Pick<Workflow, "states"> = {
      states: [{ id: "done", name: "Done", category: "done" }],
    };
    expect(firstTodoState(wf)).toBeUndefined();
    expect(remapTickets([], wf)).toEqual([]);
    expect(() => remapTickets([{ key: "A-1", status: "gone" }], wf)).toThrow("no todo state");
  });
});

describe("remapTickets with chosen moves", () => {
  const tickets = [
    { key: "DASH-1", status: "qa" },
    { key: "DASH-2", status: "blocked" },
  ];

  test("moves a removed state's tickets where the editor chose", () => {
    const moves = remapTickets(tickets, DEFAULT_WORKFLOW, { qa: "agent_review" });
    expect(moves.map((m) => [m.key, m.to])).toEqual([
      ["DASH-1", "agent_review"],
      ["DASH-2", "triage"],
    ]);
    expect(moves[0]?.reason).toBe(
      "state qa no longer exists in the workflow; moved to agent_review",
    );
  });

  test("a chosen state the workflow doesn't have falls back to the first todo state", () => {
    expect(remapTickets(tickets, DEFAULT_WORKFLOW, { qa: "nowhere" })[0]?.to).toBe("triage");
  });

  test("checkChosenMoves names moves from existing states and to missing ones", () => {
    expect(checkChosenMoves({ qa: "done" }, DEFAULT_WORKFLOW)).toEqual([]);
    expect(checkChosenMoves({ todo: "done", qa: "nowhere" }, DEFAULT_WORKFLOW)).toEqual([
      { path: "moves.todo", message: "state todo still exists" },
      {
        path: "moves.qa",
        message: "tickets of qa can't go to nowhere: it isn't a state of the workflow",
      },
    ]);
  });
});
