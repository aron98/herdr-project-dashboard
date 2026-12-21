import { describe, expect, test } from "bun:test";
import { cardPr, checksRollup, mergeStateOf, type PrRecord, ticketPr } from "./pr.ts";

const RECORD: PrRecord = {
  repo: "example/dash",
  number: 3,
  url: "https://github.com/example/dash/pull/3",
  id: "PR_3",
  state: "open",
  draft: false,
  reviews_posted: 0,
  decisions_posted: 0,
  auto_merge: true,
  pushed: "aaa",
  head: "bbb",
  mergeable: "MERGEABLE",
  merge_state: "BLOCKED",
  checks: "FAILURE",
  blocked: { reason: "checks", checks: ["test"], head: "bbb" },
  check_runs: [
    { name: "test", required: true, state: "failing", url: "https://ci.example/test" },
    { name: "lint", required: false, state: "passing" },
  ],
  polled_at: "2026-12-01T12:00:00Z",
};

describe("what the views show of a pull request (§3.1, §13.3)", () => {
  test("the checks' rollup", () => {
    expect(checksRollup("SUCCESS")).toBe("passing");
    expect(checksRollup("FAILURE")).toBe("failing");
    expect(checksRollup("ERROR")).toBe("failing");
    expect(checksRollup("PENDING")).toBe("pending");
    expect(checksRollup("EXPECTED")).toBe("pending");
    expect(checksRollup(null)).toBeNull();
    expect(checksRollup(undefined)).toBeNull();
  });

  test("whether it can merge", () => {
    expect(mergeStateOf({ mergeable: "MERGEABLE", merge_state: "CLEAN" })).toBe("mergeable");
    expect(mergeStateOf({ mergeable: "MERGEABLE", merge_state: "UNSTABLE" })).toBe("mergeable");
    expect(mergeStateOf({ mergeable: "CONFLICTING", merge_state: "BLOCKED" })).toBe("conflict");
    expect(mergeStateOf({ mergeable: "UNKNOWN", merge_state: "DIRTY" })).toBe("conflict");
    expect(mergeStateOf({ mergeable: "MERGEABLE", merge_state: "BEHIND" })).toBe("behind");
    expect(mergeStateOf({ mergeable: "MERGEABLE", merge_state: "BLOCKED" })).toBe("blocked");
    expect(mergeStateOf({ mergeable: "UNKNOWN", merge_state: "UNKNOWN" })).toBe("unknown");
    expect(mergeStateOf({})).toBe("unknown");
  });

  test("a card's badge", () => {
    expect(cardPr(RECORD)).toEqual({
      number: 3,
      url: RECORD.url as string,
      state: "ready",
      checks: "failing",
      merge: "blocked",
    });
    expect(cardPr({ ...RECORD, draft: true })?.state).toBe("draft");
    expect(cardPr({ ...RECORD, state: "merged" })?.state).toBe("merged");
    expect(cardPr({ ...RECORD, checks: null })?.checks).toBeNull();
  });

  test("no badge or detail before it is open, or without a record", () => {
    const pushed: PrRecord = {
      repo: "example/dash",
      reviews_posted: 0,
      decisions_posted: 0,
      pushed: "aaa",
    };
    expect(cardPr(pushed)).toBeNull();
    expect(cardPr(undefined)).toBeNull();
    expect(ticketPr(pushed, "opening the pull request failed: 500")).toBeNull();
    expect(ticketPr(undefined, null)).toBeNull();
  });

  test("a ticket's pull request: checks, why it is blocked, the failing step", () => {
    expect(ticketPr(RECORD, "posting a review failed: 502")).toEqual({
      forge: "github",
      repo: "example/dash",
      number: 3,
      url: RECORD.url as string,
      state: "ready",
      auto_merge: true,
      head: "bbb",
      checks: [
        { name: "test", required: true, state: "failing", url: "https://ci.example/test" },
        { name: "lint", required: false, state: "passing", url: null },
      ],
      merge: "blocked",
      blocked_reason: "required checks failing: test",
      polled_at: "2026-12-01T12:00:00Z",
      error: "posting a review failed: 502",
    });
  });

  test("blocked for pending checks, or for something the board can't do", () => {
    const pending = ticketPr(
      {
        ...RECORD,
        checks: "PENDING",
        blocked: null,
        check_runs: [{ name: "test", required: true, state: "pending" }],
      },
      null,
    );
    expect(pending?.blocked_reason).toBe("required checks pending: test");
    const approval = ticketPr(
      { ...RECORD, checks: "SUCCESS", blocked: null, check_runs: [] },
      null,
    );
    expect(approval?.blocked_reason).toMatch(/^waits for something the board can't do/);
    // Not blocked, merged or closed: no reason.
    expect(ticketPr({ ...RECORD, merge_state: "CLEAN" }, null)?.blocked_reason).toBeNull();
    expect(ticketPr({ ...RECORD, state: "merged" }, null)?.blocked_reason).toBeNull();
    // Before a poll: the pushed commit, no checks.
    const fresh = ticketPr(
      { ...RECORD, head: undefined, check_runs: undefined, polled_at: undefined },
      null,
    );
    expect(fresh).toMatchObject({ head: "aaa", checks: [], polled_at: null });
  });
});
