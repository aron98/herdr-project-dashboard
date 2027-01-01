import { describe, expect, test } from "bun:test";
import { DEFAULT_WORKFLOW } from "../workflow/default.ts";
import {
  cardPr,
  checksRollup,
  mergeStateOf,
  type PrContext,
  type PrRecord,
  prStage,
  ticketPr,
} from "./pr.ts";

const MERGING: PrContext = { stage: "integrating", approves: true };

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
  polled_head: "bbb",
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
    expect(cardPr(RECORD, MERGING)).toEqual({
      number: 3,
      url: RECORD.url as string,
      state: "ready",
      checks: "failing",
      merge: "blocked",
    });
    expect(cardPr({ ...RECORD, draft: true }, MERGING)?.state).toBe("draft");
    expect(cardPr({ ...RECORD, state: "merged" }, MERGING)?.state).toBe("merged");
    expect(cardPr({ ...RECORD, checks: null }, MERGING)?.checks).toBeNull();
  });

  test("no badge or detail before it is open, or without a record", () => {
    const pushed: PrRecord = {
      repo: "example/dash",
      reviews_posted: 0,
      decisions_posted: 0,
      pushed: "aaa",
    };
    expect(cardPr(pushed, MERGING)).toBeNull();
    expect(cardPr(undefined, MERGING)).toBeNull();
    expect(ticketPr(pushed, MERGING, "opening the pull request failed: 500")).toBeNull();
    expect(ticketPr(undefined, MERGING, null)).toBeNull();
  });

  test("a ticket's pull request: checks, why it is blocked, the failing step", () => {
    expect(ticketPr(RECORD, MERGING, "posting a review failed: 502")).toEqual({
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

  test("names the forge it is on (§8.6)", () => {
    const pr = ticketPr({ ...RECORD, forge: "bitbucket", repo: "DASH/dash" }, MERGING, null);
    expect(pr).toMatchObject({ forge: "bitbucket", repo: "DASH/dash" });
  });

  test("blocked for pending checks, or for something the board can't do", () => {
    const pending = ticketPr(
      {
        ...RECORD,
        checks: "PENDING",
        blocked: null,
        check_runs: [{ name: "test", required: true, state: "pending" }],
      },
      MERGING,
      null,
    );
    expect(pending?.blocked_reason).toBe("required checks pending: test");
    const approval = ticketPr(
      { ...RECORD, checks: "SUCCESS", blocked: null, check_runs: [] },
      MERGING,
      null,
    );
    expect(approval?.blocked_reason).toMatch(/^waits for something the board can't do/);
    // Not blocked, merged or closed: no reason.
    expect(ticketPr({ ...RECORD, merge_state: "CLEAN" }, MERGING, null)?.blocked_reason).toBeNull();
    expect(ticketPr({ ...RECORD, state: "merged" }, MERGING, null)?.blocked_reason).toBeNull();
    // Before a poll: the pushed commit, no checks.
    const fresh = ticketPr(
      { ...RECORD, head: undefined, check_runs: undefined, polled_at: undefined },
      MERGING,
      null,
    );
    expect(fresh).toMatchObject({ head: "aaa", checks: null, polled_at: null });
  });
  test("a draft is a draft, whatever GitHub calls its merge state", () => {
    const draft: PrRecord = {
      ...RECORD,
      draft: true,
      checks: "SUCCESS",
      blocked: null,
      check_runs: [{ name: "test", required: true, state: "passing" }],
    };
    for (const merge_state of ["BLOCKED", "DRAFT", "CLEAN", "UNSTABLE", "UNKNOWN", undefined]) {
      for (const stage of ["work", "human_review", "integrating"] as const) {
        const context = { stage, approves: true };
        const record = { ...draft, merge_state };
        expect(cardPr(record, context)).toMatchObject({ state: "draft", merge: "draft" });
        expect(ticketPr(record, context, null)).toMatchObject({
          merge: "draft",
          blocked_reason: null,
        });
      }
    }
    // What the person or an agent can act on still shows.
    expect(cardPr({ ...draft, merge_state: "DIRTY" }, MERGING)?.merge).toBe("conflict");
    expect(cardPr({ ...draft, merge_state: "BEHIND" }, MERGING)?.merge).toBe("behind");
  });

  test("BLOCKED for a missing approval depends on where the ticket is", () => {
    const record: PrRecord = { ...RECORD, checks: "SUCCESS", blocked: null, check_runs: [] };
    const at = (stage: PrContext["stage"], approves = true) => {
      const context = { stage, approves };
      const pr = ticketPr(record, context, null);
      expect(cardPr(record, context)?.merge).toBe(pr?.merge as never);
      return [pr?.merge, pr?.blocked_reason];
    };
    expect(at("work")).toEqual(["waiting", "waits for the ticket's work and review"]);
    expect(at("human_review")).toEqual([
      "waiting",
      "waits for your decision: Approve posts your approval on it",
    ]);
    expect(at("human_review", false)).toEqual([
      "waiting",
      "waits for your decision; an approval its base branch requires has to be given on the forge",
    ]);
    expect(at("integrating")).toEqual([
      "blocked",
      expect.stringMatching(/^waits for something the board can't do/),
    ]);
    // Failing required checks block it wherever the ticket is.
    expect(ticketPr(RECORD, { stage: "human_review", approves: true }, null)).toMatchObject({
      merge: "blocked",
      blocked_reason: "required checks failing: test",
    });
  });

  test("where the default workflow's states are", () => {
    const stages = Object.fromEntries(
      DEFAULT_WORKFLOW.states.map((s) => [s.id, prStage(DEFAULT_WORKFLOW, s.id)]),
    );
    expect(stages).toEqual({
      triage: "work",
      todo: "work",
      refined: "work",
      in_progress: "work",
      agent_review: "work",
      human_review: "human_review",
      merging: "integrating",
      done: "closed",
      cancelled: "closed",
    });
  });

  test("nothing read at another head is shown", () => {
    const moved: PrRecord = { ...RECORD, head: "ccc" };
    expect(cardPr(moved, MERGING)).toMatchObject({ checks: null, merge: "unknown" });
    expect(ticketPr(moved, MERGING, null)).toMatchObject({
      head: "ccc",
      checks: null,
      merge: "unknown",
      blocked_reason: null,
    });
    // At the new head, its checks not read yet: the old names aren't used.
    const unread: PrRecord = { ...moved, polled_head: "ccc", check_runs: undefined };
    expect(ticketPr(unread, MERGING, null)).toMatchObject({
      checks: null,
      blocked_reason: "checks failing; which ones hasn't been read yet",
    });
  });

  test("single checks show only while it is open; none at all is an empty list", () => {
    expect(ticketPr({ ...RECORD, state: "merged" }, MERGING, null)?.checks).toBeNull();
    expect(ticketPr({ ...RECORD, state: "closed" }, MERGING, null)?.checks).toBeNull();
    const none = ticketPr({ ...RECORD, checks: null, check_runs: [] }, MERGING, null);
    expect(none?.checks).toEqual([]);
  });
});
