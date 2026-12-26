import { describe, expect, test } from "bun:test";
import type { Run } from "../model/run.ts";
import { DEFAULT_WORKFLOW } from "../workflow/default.ts";
import { isResting, stopGraceMs, takeOverTarget, trackRun } from "./tracking.ts";

type Tracked = Pick<Run, "state" | "submitted_at">;
const working: Tracked = { state: "working" };
const blocked: Tracked = { state: "blocked" };
const submitted: Tracked = { state: "working", submitted_at: "2026-12-01T10:00:00Z" };

describe("trackRun (§7.8)", () => {
  test("working and blocked statuses set the run's state and cancel the stop grace", () => {
    expect(trackRun(working, { type: "status", state: "blocked" })).toEqual({
      next: { state: "blocked" },
      grace: "cancel",
    });
    expect(trackRun(blocked, { type: "status", state: "working" })).toEqual({
      next: { state: "working" },
      grace: "cancel",
    });
    expect(trackRun(working, { type: "status", state: "working" })).toEqual({ grace: "cancel" });
    expect(trackRun({ state: "starting" }, { type: "status", state: "working" })).toEqual({
      next: { state: "working" },
      grace: "cancel",
    });
  });

  test("a resting status without a submission waits for the turn", () => {
    expect(trackRun(working, { type: "status", state: "idle" })).toEqual({ grace: "keep" });
    expect(trackRun(working, { type: "status", state: null })).toEqual({ grace: "keep" });
    expect(trackRun(working, { type: "status", state: "error" })).toEqual({ grace: "keep" });
  });

  test("a blocked agent that rests again counts as working and starts the stop grace", () => {
    expect(trackRun(blocked, { type: "status", state: "idle" })).toEqual({
      next: { state: "working" },
      grace: "start",
    });
  });

  test("a turn to idle or done starts the stop grace, or submits after a submission", () => {
    expect(trackRun(working, { type: "turn", state: "idle" })).toEqual({ grace: "start" });
    expect(trackRun(working, { type: "turn", state: "done" })).toEqual({ grace: "start" });
    expect(trackRun(working, { type: "turn", state: "blocked" })).toEqual({ grace: "keep" });
    expect(trackRun(submitted, { type: "turn", state: "idle" })).toEqual({
      next: { state: "submitted" },
      grace: "cancel",
    });
  });

  test("resting after a submission submits the run", () => {
    expect(trackRun(submitted, { type: "status", state: "done" }).next).toEqual({
      state: "submitted",
    });
    expect(trackRun(submitted, { type: "submission", resting: true }).next).toEqual({
      state: "submitted",
    });
    expect(trackRun(submitted, { type: "submission", resting: false })).toEqual({ grace: "keep" });
  });

  test("the stop grace running out stops the run, or submits it", () => {
    expect(trackRun(working, { type: "grace" }).next).toEqual({ state: "stopped" });
    expect(trackRun(submitted, { type: "grace" }).next).toEqual({ state: "submitted" });
  });

  test("a terminal that ends without a submission fails the run, with why", () => {
    expect(
      trackRun(working, { type: "finished", exitCode: 1, signal: null, reason: "exited" }).next,
    ).toEqual({
      state: "failed",
      error: "the agent's terminal ended without a submission (exit code 1)",
    });
    expect(
      trackRun(working, { type: "finished", exitCode: null, signal: 1, reason: "killed" }).next,
    ).toEqual({
      state: "failed",
      error: "the agent's terminal ended without a submission (signal 1, killed)",
    });
    expect(
      trackRun(submitted, { type: "finished", exitCode: 0, signal: null, reason: "exited" }).next,
    ).toEqual({ state: "submitted" });
  });

  test("reconciliation: a missing terminal fails the run, a resting one starts the stop grace", () => {
    expect(trackRun(working, { type: "gone" }).next?.state).toBe("failed");
    expect(trackRun(submitted, { type: "gone" }).next?.state).toBe("submitted");
    expect(trackRun(working, { type: "found", state: "idle" })).toEqual({ grace: "start" });
    expect(trackRun(blocked, { type: "found", state: "idle" })).toEqual({
      next: { state: "working" },
      grace: "start",
    });
    expect(trackRun(working, { type: "found", state: "blocked" }).next).toEqual({
      state: "blocked",
    });
    expect(trackRun(submitted, { type: "found", state: "idle" }).next).toEqual({
      state: "submitted",
    });
  });

  test("a finished run never changes", () => {
    for (const state of ["submitted", "stopped", "failed", "cancelled"] as const) {
      expect(trackRun({ state }, { type: "status", state: "working" })).toEqual({ grace: "keep" });
      expect(trackRun({ state }, { type: "gone" })).toEqual({ grace: "keep" });
    }
  });

  test("isResting", () => {
    expect(isResting("idle")).toBe(true);
    expect(isResting("done")).toBe(true);
    expect(isResting("working")).toBe(false);
    expect(isResting(null)).toBe(false);
  });
});

describe("a chat run (§9.3)", () => {
  const chat = { kind: "chat", state: "working" } as const;

  test("rests between messages: still working, without a stop grace", () => {
    for (const state of ["idle", "done"]) {
      expect(trackRun(chat, { type: "status", state })).toEqual({ grace: "keep" });
      expect(trackRun(chat, { type: "turn", state })).toEqual({ grace: "keep" });
      expect(trackRun(chat, { type: "found", state })).toEqual({ grace: "keep" });
    }
    expect(trackRun(chat, { type: "grace" })).toEqual({ grace: "keep" });
    expect(trackRun(chat, { type: "submission", resting: true })).toEqual({ grace: "keep" });
  });

  test("is blocked while its agent asks something, and working again once it rests", () => {
    expect(trackRun(chat, { type: "status", state: "blocked" }).next).toEqual({ state: "blocked" });
    const asking = { kind: "chat", state: "blocked" } as const;
    expect(trackRun(asking, { type: "status", state: "idle" })).toEqual({
      next: { state: "working" },
      grace: "keep",
    });
  });

  test("fails when its terminal ends by itself or is gone", () => {
    const finished = { type: "finished", exitCode: 0, signal: null, reason: "exited" } as const;
    expect(trackRun(chat, finished).next).toMatchObject({
      state: "failed",
      error: expect.stringContaining("the chat's terminal ended"),
    });
    expect(trackRun(chat, { type: "gone" }).next?.state).toBe("failed");
  });
});

describe("stopGraceMs", () => {
  test("the project's, else the global one, else 2 minutes", () => {
    expect(stopGraceMs({ stop_grace: "30s" }, { stop_grace: "5m" })).toBe(30_000);
    expect(stopGraceMs({}, { stop_grace: "5m" })).toBe(300_000);
    expect(stopGraceMs(undefined, undefined)).toBe(120_000);
  });
});

describe("takeOverTarget (§7.8)", () => {
  test("the state an agent picks the ticket up from", () => {
    expect(takeOverTarget(DEFAULT_WORKFLOW, "in_progress")).toBe("refined");
  });

  test("the first todo state when no agent transition leads into the state", () => {
    expect(takeOverTarget(DEFAULT_WORKFLOW, "human_review")).toBe("triage");
    expect(
      takeOverTarget(
        {
          states: [
            { id: "ready", name: "Ready", category: "todo" },
            { id: "doing", name: "Doing", category: "active" },
          ],
          transitions: [{ from: "*", to: "doing", actor: ["agent"] }],
        },
        "doing",
      ),
    ).toBe("ready");
  });
});
