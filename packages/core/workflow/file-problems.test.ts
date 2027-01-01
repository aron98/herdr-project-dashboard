import { expect, test } from "bun:test";
import { workflowFileProblems } from "./file-problems.ts";

test("the workflow's problems are the project's own files' and the global workflow's", () => {
  const files = [
    { path: "projects/dash", message: "deleted" },
    { path: "projects/dash/project.toml", message: "bad" },
    { path: "projects/dash/workflow.toml", field: "states.0", message: "no name" },
    { path: "projects/dash/tickets/DASH-1.md", message: "not this" },
    { path: "projects/dashboard/workflow.toml", message: "nor this" },
    { path: "~/.config/herdr-board/workflow.toml", message: "odd" },
    { path: "~/.config/herdr-board/config.toml", message: "nor this" },
  ];
  expect(workflowFileProblems("dash", files)).toEqual([
    "projects/dash: deleted",
    "projects/dash/project.toml: bad",
    "projects/dash/workflow.toml states.0: no name",
    "~/.config/herdr-board/workflow.toml: odd",
  ]);
});
