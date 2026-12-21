import { describe, expect, test } from "bun:test";
import { BUILTIN_PROFILES } from "../model/config.ts";
import { DEFAULT_WORKFLOW } from "./default.ts";
import { validateWorkflow } from "./load.ts";

describe("default workflow", () => {
  test("validates, with the built-in agent profiles", () => {
    expect(validateWorkflow(DEFAULT_WORKFLOW, { profiles: BUILTIN_PROFILES })).toEqual({
      ok: true,
      value: DEFAULT_WORKFLOW,
    });
  });

  test("hides cancelled on the board and collapses triage (§3.1 Level 2)", () => {
    const flags = DEFAULT_WORKFLOW.states
      .filter((s) => s.hidden_on_board || s.collapsed)
      .map((s) => [s.id, Boolean(s.hidden_on_board), Boolean(s.collapsed)]);
    expect(flags).toEqual([
      ["triage", false, true],
      ["cancelled", true, false],
    ]);
  });

  test("has the states and categories of §6.4, in order", () => {
    expect(DEFAULT_WORKFLOW.states.map((s) => [s.id, s.category])).toEqual([
      ["triage", "todo"],
      ["todo", "todo"],
      ["refined", "todo"],
      ["in_progress", "active"],
      ["agent_review", "review"],
      ["human_review", "review"],
      ["merging", "review"],
      ["done", "done"],
      ["cancelled", "cancelled"],
    ]);
  });

  test("has the on_enter effects of §6.4", () => {
    const effects = Object.fromEntries(
      DEFAULT_WORKFLOW.states.map((s) => [
        s.id,
        (s.on_enter ?? []).map((e) => ("profile" in e ? `${e.effect}:${e.profile}` : e.effect)),
      ]),
    );
    expect(effects).toEqual({
      triage: ["notify"],
      todo: [],
      refined: [],
      in_progress: ["dispatch:implementer"],
      agent_review: ["review:reviewer"],
      human_review: ["notify"],
      merging: ["integrate"],
      done: ["cleanup"],
      cancelled: ["cleanup"],
    });
  });

  test("has the transitions of the §6.4 diagram", () => {
    const edges = DEFAULT_WORKFLOW.transitions.map((t) =>
      `${t.from}>${t.to} ${t.actor.join("|")} ${(t.guards ?? []).join("+")}`.trim(),
    );
    expect(edges).toEqual([
      "triage>todo human",
      "todo>refined human",
      "refined>in_progress agent|human deps_done+not_before_passed+capacity",
      "in_progress>agent_review agent has_submission",
      "agent_review>in_progress system review_failed",
      "agent_review>human_review system review_passed+not_auto_done_allowed",
      "agent_review>human_review system review_exhausted",
      "agent_review>merging system review_passed+auto_done_allowed",
      "human_review>merging human",
      "human_review>in_progress human",
      "merging>done system integrated",
      "merging>in_progress human",
      "merging>human_review system pr_closed",
      "merging>in_progress system pr_fix_needed",
      "merging>human_review system pr_fix_exhausted",
      "done>in_progress human",
      "triage>cancelled human",
      "todo>cancelled human",
      "refined>cancelled human",
      "human_review>cancelled human",
      "merging>cancelled human",
      "*>done system pr_merged",
    ]);
  });

  test("is valid in a project in pr mode: no done state integrates (§6.4)", () => {
    expect(
      validateWorkflow(DEFAULT_WORKFLOW, { profiles: BUILTIN_PROFILES, prMode: true }).ok,
    ).toBe(true);
    const old = {
      ...DEFAULT_WORKFLOW,
      states: DEFAULT_WORKFLOW.states.map((s) =>
        s.id === "done" ? { ...s, on_enter: [{ effect: "integrate" as const }] } : s,
      ),
    };
    const checked = validateWorkflow(old, { profiles: BUILTIN_PROFILES, prMode: true });
    expect(checked.ok).toBe(false);
    expect(!checked.ok && checked.problems.map((p) => p.path)).toEqual(["states.7.on_enter.0"]);
    expect(validateWorkflow(old, { profiles: BUILTIN_PROFILES }).ok).toBe(true);
  });

  test("can't be changed by accident", () => {
    expect(Object.isFrozen(DEFAULT_WORKFLOW.states)).toBe(true);
    expect(Object.isFrozen(DEFAULT_WORKFLOW.states[0])).toBe(true);
    expect(() => {
      (DEFAULT_WORKFLOW.states as unknown[]).push({});
    }).toThrow();
  });
});
