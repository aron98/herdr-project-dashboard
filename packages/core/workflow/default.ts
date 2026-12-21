/** The built-in default workflow (§6.4). */
import type { Workflow } from "../model/workflow.ts";

/**
 * The default workflow of §6.4: its diagram and its table of states. Global and
 * project `workflow.toml` files replace sections of it (see `applyOverrides`).
 *
 * `in_progress` dispatches an implementer only when an agent or the dispatcher
 * moves the ticket there, not a person; the engine applies that, not the file.
 */
export const DEFAULT_WORKFLOW: Workflow = deepFreeze({
  states: [
    {
      id: "triage",
      name: "Triage",
      category: "todo",
      collapsed: true,
      on_enter: [{ effect: "notify" }],
    },
    { id: "todo", name: "To do", category: "todo" },
    { id: "refined", name: "Refined", category: "todo" },
    {
      id: "in_progress",
      name: "In progress",
      category: "active",
      on_enter: [{ effect: "dispatch", profile: "implementer" }],
    },
    {
      id: "agent_review",
      name: "Agent review",
      category: "review",
      on_enter: [{ effect: "review", profile: "reviewer" }],
    },
    {
      id: "human_review",
      name: "Human review",
      category: "review",
      on_enter: [{ effect: "notify" }],
    },
    {
      id: "merging",
      name: "Merging",
      category: "review",
      on_enter: [{ effect: "integrate" }],
    },
    {
      id: "done",
      name: "Done",
      category: "done",
      on_enter: [{ effect: "cleanup" }],
    },
    {
      id: "cancelled",
      name: "Cancelled",
      category: "cancelled",
      hidden_on_board: true,
      on_enter: [{ effect: "cleanup" }],
    },
  ],
  transitions: [
    { from: "triage", to: "todo", actor: ["human"] },
    { from: "todo", to: "refined", actor: ["human"] },
    {
      from: "refined",
      to: "in_progress",
      actor: ["agent", "human"],
      guards: ["deps_done", "not_before_passed", "capacity"],
    },
    { from: "in_progress", to: "agent_review", actor: ["agent"], guards: ["has_submission"] },
    { from: "agent_review", to: "in_progress", actor: ["system"], guards: ["review_failed"] },
    {
      from: "agent_review",
      to: "human_review",
      actor: ["system"],
      guards: ["review_passed", "not_auto_done_allowed"],
    },
    { from: "agent_review", to: "human_review", actor: ["system"], guards: ["review_exhausted"] },
    {
      from: "agent_review",
      to: "merging",
      actor: ["system"],
      guards: ["review_passed", "auto_done_allowed"],
    },
    { from: "human_review", to: "merging", actor: ["human"] },
    { from: "human_review", to: "in_progress", actor: ["human"] },
    { from: "merging", to: "done", actor: ["system"], guards: ["integrated"] },
    { from: "merging", to: "in_progress", actor: ["human"] },
    { from: "merging", to: "human_review", actor: ["system"], guards: ["pr_closed"] },
    // The pull request can't merge as it is: a fix run, or the person once
    // the fix runs are used up (§8.5).
    { from: "merging", to: "in_progress", actor: ["system"], guards: ["pr_fix_needed"] },
    { from: "merging", to: "human_review", actor: ["system"], guards: ["pr_fix_exhausted"] },
    { from: "done", to: "in_progress", actor: ["human"] },
    { from: "triage", to: "cancelled", actor: ["human"] },
    { from: "todo", to: "cancelled", actor: ["human"] },
    { from: "refined", to: "cancelled", actor: ["human"] },
    { from: "human_review", to: "cancelled", actor: ["human"] },
    { from: "merging", to: "cancelled", actor: ["human"] },
    // A pull request merged by hand closes its ticket from any state but a
    // cancelled one (§6.4, §8.5).
    { from: "*", to: "done", actor: ["system"], guards: ["pr_merged"] },
  ],
});

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
