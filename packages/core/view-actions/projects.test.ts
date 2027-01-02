import { describe, expect, test } from "bun:test";
import type { RemovalPreview } from "../model/pause.ts";
import {
  canResume,
  pauseDone,
  pausedText,
  pausePath,
  removalBody,
  removalChanged,
  removalDone,
  removalLines,
  removalNamed,
} from "./projects.ts";

const PREVIEW: RemovalPreview = {
  project: "dash",
  name: "Dashboard",
  tickets: 3,
  open_tickets: 1,
  runs: [
    { run: "r1", kind: "implement", ticket: "DASH-1", node: "gpu-box" },
    { run: "r2", kind: "chat", ticket: null, node: "gpu-box" },
  ],
  chats: 1,
  schedules: 2,
  worktrees: [{ node: "gpu-box", path: "/w/DASH-1" }],
  unmerged: [
    {
      node: "gpu-box",
      ticket: "DASH-1",
      branch: "board/DASH-1",
      commits: 2,
      uncommitted: 1,
      worktree: "/w/DASH-1",
    },
  ],
  issues: [{ ticket: "DASH-1", issue: "example/dash#4", url: "https://example.com/4" }],
  pull_requests: [{ ticket: "DASH-1", number: 7, url: "https://example.com/7" }],
  unknown_nodes: ["server"],
  seen: "abc",
};

describe("pausing in the views", () => {
  test("a project's pause and everything's", () => {
    expect(pausePath(null, "pause")).toBe("/v1/pause");
    expect(pausePath("dash", "resume")).toBe("/v1/projects/dash/resume");
    const since = "2026-11-30T10:00:00Z";
    expect(pausedText({ since, all: false })).toStartWith("Paused since");
    expect(pausedText({ since, all: true })).toStartWith("Everything is paused since");
    expect(pausedText({ since })).toStartWith("Everything is paused since");
    expect(canResume({ since, all: false })).toBe(true);
    expect(canResume({ since, all: true })).toBe(false);
    expect(canResume(undefined)).toBe(false);
  });

  test("says which agents go on, and which couldn't be ended", () => {
    const running = [{ run: "r1", ticket: "DASH-1", node: "gpu-box" }];
    expect(pauseDone("dash", "finish", { paused: null, running })).toEqual({
      text: "Paused dash. 1 agent finishes its run: DASH-1 on gpu-box.",
      error: false,
    });
    expect(pauseDone(null, "end", { paused: null, running }).error).toBe(true);
    expect(pauseDone(null, "end", { paused: null, running: [] }).text).toBe(
      "Paused every project. No agent is left.",
    );
  });
});

describe("deleting in the views", () => {
  test("names what goes, what isn't merged and what stays", () => {
    expect(removalLines(PREVIEW)).toEqual([
      "Deleting Dashboard (dash) takes away:",
      "  3 tickets (1 open)",
      "  1 open run, ended: DASH-1 on gpu-box",
      "  1 open chat, ended",
      "  2 schedules",
      "  1 worktree: /w/DASH-1 on gpu-box",
      "Not merged:",
      "  board/DASH-1 on gpu-box: 2 commits that aren't merged and 1 uncommitted change, lost with its worktree",
      "  server can't be looked at now: work there may not be merged; it is cleaned up once it can be reached",
      "These stay:",
      "  the clones and their branches",
      "  1 open pull request, unless you have them closed: https://example.com/7",
      "  1 linked issue: example/dash#4",
    ]);
  });

  test("needs the project's name or slug, and sends what was seen", () => {
    expect(removalNamed(PREVIEW, " Dashboard ")).toBe(true);
    expect(removalNamed(PREVIEW, "dash")).toBe(true);
    expect(removalNamed(PREVIEW, "")).toBe(false);
    expect(removalBody(PREVIEW, "dash ", false)).toEqual({ name: "dash", seen: "abc" });
    expect(removalBody(PREVIEW, "dash", true)).toMatchObject({ close_pull_requests: true });
  });

  test("a refusal as it changed since brings what it holds now", () => {
    const refused = { code: "confirmation_required", details: { preview: PREVIEW } };
    expect(removalChanged(refused)).toEqual(PREVIEW);
    expect(removalChanged({ code: "wrong_name" })).toBeNull();
  });

  test("says how to put it back, and what is still to be cleaned up", () => {
    expect(
      removalDone({
        project: "dash",
        commit: "c",
        restore: "git -C /data checkout c -- projects/dash",
        waiting_nodes: ["server"],
        closed_pull_requests: [],
      }),
    ).toEqual([
      "Deleted dash.",
      "To put its folder back, on the engine's machine: git -C /data checkout c -- projects/dash",
      "server: agents and worktrees there go once it can be reached.",
    ]);
  });
});
