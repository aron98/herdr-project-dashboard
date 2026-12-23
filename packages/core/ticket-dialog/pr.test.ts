import { describe, expect, test } from "bun:test";
import type { TicketPr } from "../model/pr.ts";
import { fixLines, pullRequestView } from "./pr.ts";

const PR: TicketPr = {
  forge: "github",
  repo: "example/dash",
  number: 12,
  url: "https://github.com/example/dash/pull/12",
  state: "ready",
  auto_merge: true,
  head: "abc123",
  checks: [
    { name: "test", required: true, state: "failing", url: "https://ci.example/test" },
    { name: "lint", required: true, state: "passing", url: null },
    { name: "build", required: true, state: "pending", url: null },
    { name: "coverage", required: false, state: "failing", url: null },
    { name: "docs", required: false, state: "passing", url: null },
  ],
  merge: "blocked",
  blocked_reason: "required checks failing: test",
  polled_at: "2026-12-01T12:00:00Z",
  error: null,
};

describe("the Pull request line (§3.1 Details)", () => {
  test("its link, ready with auto-merge, required checks, others, merge state and poll", () => {
    const view = pullRequestView({ pr: PR });
    expect(view).toMatchObject({
      number: 12,
      label: "#12",
      url: PR.url,
      summary: "ready, auto-merge on",
      merge: "blocked: required checks failing: test",
      mergeTone: "bad",
      others: "2 other checks, 1 failing",
      error: null,
    });
    expect(view?.checks).toEqual([
      { name: "test", state: "failing", glyph: "✕", url: "https://ci.example/test", tone: "bad" },
      { name: "lint", state: "passing", glyph: "✓", url: null, tone: "ok" },
      { name: "build", state: "pending", glyph: "…", url: null, tone: "muted" },
    ]);
    expect(view?.polled).toMatch(/^polled 2026-12-01 \d\d:00$/);
  });

  test("a draft, a conflict, a failing step, no poll yet", () => {
    const view = pullRequestView({
      pr: {
        ...PR,
        state: "draft",
        auto_merge: false,
        checks: [],
        merge: "conflict",
        blocked_reason: null,
        polled_at: null,
        error: "pushing the branch failed: refused",
      },
    });
    expect(view).toMatchObject({
      summary: "draft",
      merge: "conflict with its base branch",
      mergeTone: "bad",
      checks: [],
      others: "",
      polled: "not polled yet",
      error: "pushing the branch failed: refused",
    });
  });

  test("a draft, and one that waits for the board or the person, isn't blocked", () => {
    const draft = { ...PR, state: "draft", merge: "draft", blocked_reason: null };
    expect(pullRequestView({ pr: draft })).toMatchObject({
      merge: "a draft: the board marks it ready in human review",
      mergeTone: "muted",
    });
    const waiting = { ...PR, merge: "waiting", blocked_reason: "waits for your decision" };
    expect(pullRequestView({ pr: waiting })).toMatchObject({
      merge: "waits for your decision",
      mergeTone: "muted",
    });
  });

  test("checks the last poll didn't read are said to be unknown, not left out", () => {
    const unread = { ...PR, checks: null };
    expect(pullRequestView({ pr: unread })).toMatchObject({
      checks: [],
      others: "single checks not known right now",
    });
    // Not polled yet says enough; merged or closed, they no longer matter; none is none.
    expect(pullRequestView({ pr: { ...unread, polled_at: null } })?.others).toBe("");
    expect(pullRequestView({ pr: { ...unread, state: "merged" } })?.others).toBe("");
    expect(pullRequestView({ pr: { ...PR, checks: [] } })?.others).toBe("");
  });

  test("merged or closed: no merge state", () => {
    expect(pullRequestView({ pr: { ...PR, state: "merged" } })).toMatchObject({
      summary: "merged",
      merge: "",
    });
    expect(pullRequestView({ pr: { ...PR, state: "closed" } })?.summary).toBe("closed");
    expect(pullRequestView({ pr: { ...PR, merge: "mergeable" } })?.mergeTone).toBe("ok");
    expect(pullRequestView({ pr: { ...PR, merge: "behind" } })?.merge).toBe(
      "behind its base branch",
    );
  });

  test("without a pull request: null", () => {
    expect(pullRequestView({ pr: null })).toBeNull();
    expect(pullRequestView({})).toBeNull();
    expect(pullRequestView(null)).toBeNull();
  });
});

describe("the fix requests on the Review tab (§3.1, §8.5)", () => {
  test("latest first: failing checks with their links, and a conflict", () => {
    const lines = fixLines({
      fixes: [
        {
          ticket: "DASH-1",
          number: 1,
          reason: "checks",
          pr: PR.url,
          head: "board/DASH-1@abc123",
          base: "main@def456",
          checks: [{ name: "test", conclusion: "failure", url: "https://ci.example/test" }],
          at: "2026-12-01T12:00:00Z",
        },
        {
          ticket: "DASH-1",
          number: 2,
          reason: "conflict",
          pr: PR.url,
          head: "board/DASH-1@fed987",
          base: "main@def456",
          checks: [],
          at: "2026-12-01T13:00:00Z",
        },
      ],
    });
    expect(lines.map((l) => [l.number, l.what, l.head])).toEqual([
      [2, "Conflict with main", "fed987"],
      [1, "Failing checks: test", "abc123"],
    ]);
    expect(lines[1]?.checks).toEqual([
      { name: "test", conclusion: "failure", url: "https://ci.example/test" },
    ]);
  });

  test("none, or no answer yet: empty", () => {
    expect(fixLines({ fixes: [] })).toEqual([]);
    expect(fixLines(undefined)).toEqual([]);
  });
});
