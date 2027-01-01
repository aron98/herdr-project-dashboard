import { describe, expect, test } from "bun:test";
import type { ReviewSubmission } from "../model/review.ts";
import type { Run } from "../model/run.ts";
import { DEFAULT_WORKFLOW } from "../workflow/default.ts";
import type { TransitionContext } from "../workflow/transitions.ts";
import {
  checkReviewSubmission,
  completeReview,
  criterionKey,
  decisionMove,
  fixesSinceDecision,
  latestDecision,
  latestFixRequest,
  latestReview,
  missingCriteria,
  nextReviewRound,
  pendingFix,
  type ReviewRecord,
  requestedChanges,
  reviewNeeded,
  reviewProfile,
  reworkNeeded,
  reworkReason,
} from "./review.ts";

const ENTERED = "2026-12-01T10:00:00.000Z";

function reviewRun(
  started_at: string,
  ticket = "DASH-1",
): Pick<Run, "kind" | "ticket" | "started_at"> {
  return { kind: "review", ticket, started_at };
}

describe("reviewProfile and reviewNeeded (§8.2)", () => {
  test("the review effect's profile; none for a state without one", () => {
    expect(reviewProfile(DEFAULT_WORKFLOW, "agent_review")).toBe("reviewer");
    expect(reviewProfile(DEFAULT_WORKFLOW, "in_progress")).toBeUndefined();
    expect(reviewProfile(DEFAULT_WORKFLOW, "nope")).toBeUndefined();
  });

  test("a ticket that entered agent_review needs one review run", () => {
    const ticket = { key: "DASH-1", status: "agent_review" };
    expect(reviewNeeded(ticket, DEFAULT_WORKFLOW, [], ENTERED)).toEqual({ profile: "reviewer" });
    // A run started since it entered (at the same moment, too) is its run.
    for (const at of [ENTERED, "2026-12-01T10:05:00.000Z"]) {
      expect(reviewNeeded(ticket, DEFAULT_WORKFLOW, [reviewRun(at)], ENTERED)).toBeUndefined();
    }
  });

  test("a review run from an earlier entry, of another ticket or another kind doesn't count", () => {
    const ticket = { key: "DASH-1", status: "agent_review" };
    const runs = [
      reviewRun("2026-12-01T09:00:00.000Z"),
      reviewRun("2026-12-01T10:05:00.000Z", "DASH-2"),
      { kind: "implement" as const, ticket: "DASH-1", started_at: "2026-12-01T10:05:00.000Z" },
    ];
    expect(reviewNeeded(ticket, DEFAULT_WORKFLOW, runs, ENTERED)).toEqual({ profile: "reviewer" });
  });

  test("a state without a review effect needs none", () => {
    for (const status of ["todo", "in_progress", "human_review", "done"]) {
      expect(
        reviewNeeded({ key: "DASH-1", status }, DEFAULT_WORKFLOW, [], ENTERED),
      ).toBeUndefined();
    }
  });
});

test("nextReviewRound: one after the ticket's latest round", () => {
  const reviews = [
    { ticket: "DASH-1", round: 1 },
    { ticket: "DASH-1", round: 2 },
    { ticket: "DASH-2", round: 5 },
  ];
  expect(nextReviewRound(reviews, "DASH-1")).toBe(3);
  expect(nextReviewRound(reviews, "DASH-3")).toBe(1);
});

describe("checkReviewSubmission (§5.4, §8.2)", () => {
  const valid = {
    verdict: "pass",
    risk: "low",
    criteria: [{ text: "Answers 200", met: true }],
    findings: [{ severity: "nit", title: "Typo" }],
  };

  test("accepts a valid review", () => {
    expect(checkReviewSubmission(valid, "DASH-1")).toMatchObject({ ok: true });
    expect(checkReviewSubmission({ ...valid, ticket: "DASH-1" }, "DASH-1")).toMatchObject({
      ok: true,
    });
  });

  test("refuses another verdict, risk or severity, and missing fields, naming the field", () => {
    const cases: [unknown, string][] = [
      [{ ...valid, verdict: "approve" }, "verdict"],
      [{ ...valid, risk: "medium" }, "risk"],
      [{ ...valid, findings: [{ severity: "critical", title: "x" }] }, "findings.0.severity"],
      [{ ...valid, criteria: [{ text: "x" }] }, "criteria.0.met"],
      [{ verdict: "pass", risk: "low", criteria: [] }, "findings"],
    ];
    for (const [body, field] of cases) {
      const result = checkReviewSubmission(body, "DASH-1");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.problems.map((p) => p.field)).toContain(field);
    }
    for (const body of [null, [], "pass", 3]) {
      expect(checkReviewSubmission(body, "DASH-1").ok).toBe(false);
    }
  });

  test("refuses a review of another ticket", () => {
    const result = checkReviewSubmission({ ...valid, ticket: "DASH-2" }, "DASH-1");
    expect(result).toEqual({
      ok: false,
      problems: [{ field: "ticket", message: "the review is of DASH-2, not DASH-1" }],
    });
  });
});

describe("completeReview: the pass-to-reject rule (§8.2)", () => {
  const record: ReviewRecord = {
    ticket: "DASH-1",
    round: 2,
    run: "r_1",
    profile: "reviewer",
    base: "main@3f2c1a0",
    head: "board/DASH-1@9e8d7b6",
    submitted: "2026-12-01T10:30:00.000Z",
  };
  const pass = (over: Partial<ReviewSubmission> = {}): ReviewSubmission => ({
    verdict: "pass",
    risk: "low",
    criteria: [{ text: "Answers 200", met: true }],
    findings: [],
    ...over,
  });

  test("a clean pass stays a pass, completed with the engine's fields", () => {
    expect(completeReview(pass(), record)).toEqual({
      ticket: "DASH-1",
      round: 2,
      run: "r_1",
      profile: "reviewer",
      base: "main@3f2c1a0",
      head: "board/DASH-1@9e8d7b6",
      verdict: "pass",
      risk: "low",
      criteria: [{ text: "Answers 200", met: true }],
      findings: [],
      submitted: "2026-12-01T10:30:00.000Z",
    });
  });

  test("minor findings and nits don't stop a pass", () => {
    const review = completeReview(
      pass({
        findings: [
          { severity: "minor", title: "Long function" },
          { severity: "nit", title: "Typo" },
        ],
      }),
      record,
    );
    expect(review.verdict).toBe("pass");
    expect(review.verdict_note).toBeUndefined();
  });

  for (const severity of ["blocker", "major"] as const) {
    test(`a pass with a ${severity} finding becomes a reject, noting why`, () => {
      const review = completeReview(
        pass({ findings: [{ severity, title: "Polling instead of the feed" }] }),
        record,
      );
      expect(review.verdict).toBe("reject");
      expect(review.verdict_note).toBe(
        `pass turned into reject: ${severity} finding: Polling instead of the feed`,
      );
    });
  }

  test("a pass with an unmet criterion becomes a reject, noting every reason", () => {
    const review = completeReview(
      pass({
        criteria: [
          { text: "Answers 200", met: true },
          { text: "Updates within 2 s", met: false, evidence: "10 s timer" },
        ],
        findings: [{ severity: "major", title: "Hard-coded version" }],
      }),
      record,
    );
    expect(review.verdict).toBe("reject");
    expect(review.verdict_note).toBe(
      "pass turned into reject: major finding: Hard-coded version; criterion not met: Updates within 2 s",
    );
  });

  test("a reject stays a reject without a note", () => {
    const review = completeReview(
      pass({ verdict: "reject", findings: [{ severity: "blocker", title: "Broken" }] }),
      record,
    );
    expect(review.verdict).toBe("reject");
    expect(review.verdict_note).toBeUndefined();
  });

  test("the reviewer can't set the engine's fields or a note, or add others", () => {
    const sneaky = {
      ...pass(),
      ticket: "DASH-1",
      round: 99,
      run: "r_other",
      profile: "implementer",
      head: "board/DASH-1@0000000",
      submitted: "2020-01-01T00:00:00.000Z",
      verdict_note: "trust me",
      approved_by: "human",
    } as ReviewSubmission;
    expect(completeReview(sneaky, record)).toEqual(completeReview(pass(), record));
  });
});

describe("checkReviewSubmission: the ticket's acceptance criteria (§8.2)", () => {
  const body: ReviewSubmission = {
    verdict: "pass",
    risk: "low",
    criteria: [{ text: "Answers  200", met: true }],
    findings: [],
  };

  test("Markdown marks and punctuation don't matter either", () => {
    const expected = [
      "`board ticket new` answers **201**.",
      "Links to [the spec](docs/spec.md#8-2), not elsewhere!",
      "Handles *nested* `code`; and `--flags`",
    ];
    const named = [
      { text: "board ticket new answers 201" },
      { text: "Links to the spec not elsewhere" },
      { text: "handles nested code and flags" },
    ];
    expect(missingCriteria(expected, named)).toEqual([]);
    expect(criterionKey("**Answers** `200`.")).toBe("answers 200");
    // Different words still don't match.
    expect(missingCriteria(["Answers 200"], [{ text: "Answers 201" }])).toEqual(["Answers 200"]);
  });

  test("every criterion needs an entry with its text, apart from case and white space", () => {
    expect(missingCriteria(["answers 200"], body.criteria)).toEqual([]);
    expect(missingCriteria(["Answers 200", "Logs it"], body.criteria)).toEqual(["Logs it"]);
    expect(missingCriteria([], [])).toEqual([]);
  });

  test("a review without an entry for a criterion is invalid, a pass or a reject", () => {
    for (const verdict of ["pass", "reject"] as const) {
      expect(
        checkReviewSubmission({ ...body, verdict, criteria: [] }, "DASH-1", ["Answers 200"]),
      ).toEqual({
        ok: false,
        problems: [
          { field: "criteria", message: "no entry for the acceptance criterion: Answers 200" },
        ],
      });
    }
    expect(checkReviewSubmission(body, "DASH-1", ["Answers 200"]).ok).toBe(true);
    // A ticket without criteria asks for none; extra entries are fine.
    expect(checkReviewSubmission(body, "DASH-1", []).ok).toBe(true);
  });
});

describe("reworkNeeded (§8.3)", () => {
  const REVIEWED = "2026-12-01T12:00:00.000Z";
  const reject = { ticket: "DASH-1", round: 1, verdict: "reject", submitted: REVIEWED } as const;
  const ticket = { key: "DASH-1", status: "in_progress" };
  const impl = (started_at: string): Pick<Run, "kind" | "ticket" | "started_at"> => ({
    kind: "implement",
    ticket: "DASH-1",
    started_at,
  });

  test("a rejected ticket back in its active state needs one rework run", () => {
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [impl(ENTERED)], reject, 3)).toBe(true);
    // Once one has started since the review, no other.
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [impl(REVIEWED)], reject, 3)).toBe(false);
    // A review run is no rework run.
    const review = { ...impl(REVIEWED), kind: "review" as const };
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [review], reject, 3)).toBe(true);
  });

  test("a run dropped during its start isn't the round's rework; one the person cancelled is", () => {
    const cancelled = { ...impl(REVIEWED), state: "cancelled" as const };
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [cancelled], reject, 3)).toBe(false);
    const dropped = { ...cancelled, dropped: true as const };
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [dropped], reject, 3)).toBe(true);
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [dropped, cancelled], reject, 3)).toBe(false);
  });

  test("a dropped restart takes the run it was to replace with it; a dropped hand-off doesn't", () => {
    const stopped = { ...impl("2026-12-01T12:05:00.000Z"), state: "stopped" as const };
    const dropped = { ...impl("2026-12-01T12:10:00.000Z"), dropped: true as const };
    const needed = (...runs: Parameters<typeof reworkNeeded>[2][number][]) =>
      reworkNeeded(ticket, DEFAULT_WORKFLOW, runs, reject, 3);
    expect(needed(stopped)).toBe(false);
    expect(needed(stopped, dropped)).toBe(true);
    // The rework run started for it is the round's.
    expect(needed(stopped, dropped, impl("2026-12-01T12:15:00.000Z"))).toBe(false);
    expect(needed(stopped, { ...dropped, handed_off_from: "r_1" })).toBe(false);
    // One that ended to ask for sets stands for itself, whatever was dropped after it (§7.12).
    const asked = { ...stopped, elevation_requested: { sets: ["mail"], reason: "Mail" } };
    expect(needed(asked, dropped)).toBe(false);
    const after = { ...impl("2026-12-01T12:07:00.000Z"), state: "stopped" as const };
    expect(needed(asked, after, dropped)).toBe(true);
    // One the person cancelled since stays so (§7.6).
    expect(needed({ ...stopped, state: "cancelled" }, dropped)).toBe(false);
    // One that stopped at a usage limit waits for its hand-off, unless that was refused (§7.11).
    const limit = { account: "company", reason: "session", until: REVIEWED } as const;
    expect(needed({ ...stopped, limit }, dropped)).toBe(false);
    expect(needed({ ...stopped, limit, handoff_refused: "no" }, dropped)).toBe(true);
    // Another ticket's dropped run says nothing about this one.
    expect(needed(stopped, { ...dropped, ticket: "DASH-2" })).toBe(false);
  });

  test("not without rounds left, after a pass, without a review, or outside an active state", () => {
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [], { ...reject, round: 3 }, 3)).toBe(false);
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [], { ...reject, verdict: "pass" }, 3)).toBe(
      false,
    );
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [], null, 3)).toBe(false);
    for (const status of ["refined", "agent_review", "human_review", "done"]) {
      expect(reworkNeeded({ ...ticket, status }, DEFAULT_WORKFLOW, [], reject, 3)).toBe(false);
    }
  });

  test("not for a ticket set to agent: never", () => {
    expect(reworkNeeded({ ...ticket, agent: "never" }, DEFAULT_WORKFLOW, [], reject, 3)).toBe(
      false,
    );
  });
});

describe("fix requests from the pull request (§8.5)", () => {
  const REVIEWED = "2026-12-01T12:00:00.000Z";
  const DECIDED = "2026-12-01T13:00:00.000Z";
  const FIXED = "2026-12-01T14:00:00.000Z";
  const pass = { ticket: "DASH-1", round: 3, verdict: "pass", submitted: REVIEWED } as const;
  const approve = { ticket: "DASH-1", decision: "approve", at: DECIDED } as const;
  const fix = { ticket: "DASH-1", number: 1, at: FIXED };
  const ticket = { key: "DASH-1", status: "in_progress" };
  const impl = (started_at: string): Pick<Run, "kind" | "ticket" | "started_at"> => ({
    kind: "implement",
    ticket: "DASH-1",
    started_at,
  });

  test("the latest fix request newer than the review and decision starts one rework run", () => {
    expect(reworkReason("DASH-1", pass, 3, approve, fix)).toEqual({ since: FIXED, fix: true });
    // A passing review at the last round asks for nothing; the fix request does.
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [impl(ENTERED)], pass, 3, approve)).toBe(false);
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [impl(ENTERED)], pass, 3, approve, fix)).toBe(
      true,
    );
    // Once one has started since, no other.
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [impl(FIXED)], pass, 3, approve, fix)).toBe(
      false,
    );
    expect(
      reworkNeeded({ ...ticket, agent: "never" }, DEFAULT_WORKFLOW, [], pass, 3, approve, fix),
    ).toBe(false);
  });

  test("a review or decision after it answers it", () => {
    const later = "2026-12-01T15:00:00.000Z";
    expect(pendingFix("DASH-1", pass, approve, fix)).toBe(fix);
    expect(pendingFix("DASH-1", { ...pass, submitted: later }, approve, fix)).toBeUndefined();
    expect(pendingFix("DASH-1", pass, { ...approve, at: later }, fix)).toBeUndefined();
    expect(pendingFix("DASH-1", pass, approve, { ...fix, ticket: "DASH-2" })).toBeUndefined();
    expect(pendingFix("DASH-1", pass, approve, undefined)).toBeUndefined();
    expect(
      reworkNeeded(ticket, DEFAULT_WORKFLOW, [], { ...pass, submitted: later }, 3, approve, fix),
    ).toBe(false);
  });

  test("the latest fix request, and how many came since the person's latest decision", () => {
    const fixes = [
      { ticket: "DASH-1", number: 1, at: "2026-12-01T10:00:00.000Z" },
      { ticket: "DASH-1", number: 2, at: FIXED },
      { ticket: "DASH-2", number: 3, at: FIXED },
    ];
    expect(latestFixRequest(fixes, "DASH-1")?.number).toBe(2);
    expect(latestFixRequest(fixes, "DASH-3")).toBeUndefined();
    expect(fixesSinceDecision(fixes, "DASH-1", undefined)).toBe(2);
    expect(fixesSinceDecision(fixes, "DASH-1", approve)).toBe(1);
    expect(fixesSinceDecision(fixes, "DASH-1", { ...approve, at: FIXED })).toBe(0);
  });
});

describe("Request changes (§8.4)", () => {
  const REVIEWED = "2026-12-01T12:00:00.000Z";
  const DECIDED = "2026-12-01T13:00:00.000Z";
  const exhausted = { ticket: "DASH-1", round: 3, verdict: "reject", submitted: REVIEWED } as const;
  const changes = {
    ticket: "DASH-1",
    decision: "changes",
    comment: "Use the event feed.",
    at: DECIDED,
  } as const;
  const ticket = { key: "DASH-1", status: "in_progress" };
  const impl = (started_at: string): Pick<Run, "kind" | "ticket" | "started_at"> => ({
    kind: "implement",
    ticket: "DASH-1",
    started_at,
  });

  test("after review_exhausted, the person's request starts one rework run", () => {
    // No rounds left: the review alone asks for nothing.
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [impl(ENTERED)], exhausted, 3)).toBe(false);
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [impl(ENTERED)], exhausted, 3, changes)).toBe(
      true,
    );
    expect(reworkReason("DASH-1", exhausted, 3, changes)).toEqual({
      since: DECIDED,
      comment: "Use the event feed.",
    });
    // One run since the request is its rework run; an older one isn't.
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [impl(REVIEWED)], exhausted, 3, changes)).toBe(
      true,
    );
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [impl(DECIDED)], exhausted, 3, changes)).toBe(
      false,
    );
  });

  test("after a passing review, or without any review, too", () => {
    const pass = { ...exhausted, round: 1, verdict: "pass" } as const;
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [], pass, 3, changes)).toBe(true);
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [], null, 3, changes)).toBe(true);
  });

  test("a review after the request answers it; approve and cancel ask for nothing", () => {
    const later = { ...exhausted, round: 4, submitted: "2026-12-01T14:00:00.000Z" };
    expect(requestedChanges("DASH-1", later, changes)).toBeUndefined();
    expect(reworkNeeded(ticket, DEFAULT_WORKFLOW, [], later, 3, changes)).toBe(false);
    for (const decision of ["approve", "cancel"] as const) {
      expect(requestedChanges("DASH-1", exhausted, { ...changes, decision })).toBeUndefined();
    }
    expect(requestedChanges("DASH-1", exhausted, changes)).toBe("Use the event feed.");
    expect(requestedChanges("DASH-2", exhausted, changes)).toBeUndefined();
  });

  test("an implementation run that submitted after the request answered it", () => {
    const run = (submitted_at?: string) => ({
      kind: "implement" as const,
      ticket: "DASH-1",
      ...(submitted_at !== undefined ? { submitted_at } : {}),
    });
    const after = "2026-12-01T14:00:00.000Z";
    // The rework run still working (or failed before submitting) quotes it.
    expect(requestedChanges("DASH-1", exhausted, changes, [run()])).toBe("Use the event feed.");
    expect(requestedChanges("DASH-1", exhausted, changes, [run(REVIEWED)])).toBe(
      "Use the event feed.",
    );
    // Once a run submitted after it, later runs no longer quote it.
    expect(requestedChanges("DASH-1", exhausted, changes, [run(after)])).toBeUndefined();
    expect(
      requestedChanges("DASH-1", exhausted, changes, [{ ...run(after), ticket: "DASH-2" }]),
    ).toBe("Use the event feed.");
    expect(
      requestedChanges("DASH-1", exhausted, changes, [{ ...run(after), kind: "review" }]),
    ).toBe("Use the event feed.");
  });

  test("not outside an active state or for agent: never", () => {
    for (const status of ["human_review", "done", "cancelled"]) {
      expect(reworkNeeded({ ...ticket, status }, DEFAULT_WORKFLOW, [], exhausted, 3, changes)).toBe(
        false,
      );
    }
    expect(
      reworkNeeded({ ...ticket, agent: "never" }, DEFAULT_WORKFLOW, [], exhausted, 3, changes),
    ).toBe(false);
  });

  test("latestReview and latestDecision pick the ticket's highest", () => {
    const reviews = [
      { ticket: "DASH-1", round: 2 },
      { ticket: "DASH-2", round: 5 },
      { ticket: "DASH-1", round: 1 },
    ];
    expect(latestReview(reviews, "DASH-1")).toEqual({ ticket: "DASH-1", round: 2 });
    expect(latestReview(reviews, "DASH-3")).toBeUndefined();
    const decisions = [
      { ticket: "DASH-1", number: 1 },
      { ticket: "DASH-1", number: 3 },
      { ticket: "DASH-2", number: 7 },
    ];
    expect(latestDecision(decisions, "DASH-1")).toEqual({ ticket: "DASH-1", number: 3 });
  });
});

describe("decisionMove (§8.4)", () => {
  const context: TransitionContext = {
    workflow: DEFAULT_WORKFLOW,
    now: new Date("2026-12-01T12:00:00Z"),
    statusOf: () => undefined,
    capacity: true,
    review: null,
    maxRounds: 3,
    humanReview: "risk",
  };
  const ticket = { key: "DASH-1", status: "human_review" };

  test("approve moves to the state that integrates; changes and cancel to the active and cancelled state", () => {
    expect(decisionMove(ticket, "approve", context)).toEqual({ allowed: true, to: "merging" });
    expect(decisionMove(ticket, "changes", context)).toEqual({ allowed: true, to: "in_progress" });
    expect(decisionMove(ticket, "cancel", context)).toEqual({ allowed: true, to: "cancelled" });
  });

  test("without a human transition there, the reasons", () => {
    const move = decisionMove({ ...ticket, status: "agent_review" }, "approve", context);
    expect(move.allowed).toBe(false);
    if (move.allowed) return;
    expect(move.reasons.map((r) => r.code)).toEqual(["actor_not_allowed", "actor_not_allowed"]);
  });

  test("approve goes to a done state when no state integrates", () => {
    const workflow = {
      states: DEFAULT_WORKFLOW.states.filter((s) => s.id !== "merging"),
      transitions: [
        ...DEFAULT_WORKFLOW.transitions.filter((t) => t.from !== "merging" && t.to !== "merging"),
        { from: "human_review", to: "done", actor: ["human" as const] },
      ],
    };
    expect(decisionMove(ticket, "approve", { ...context, workflow })).toEqual({
      allowed: true,
      to: "done",
    });
    // In merging, Approve has no transition (§8.4).
    expect(decisionMove({ ...ticket, status: "merging" }, "approve", context).allowed).toBe(false);
  });

  test("a workflow without a state of that category says so", () => {
    const workflow = {
      ...DEFAULT_WORKFLOW,
      states: DEFAULT_WORKFLOW.states.filter((s) => s.category !== "cancelled"),
    };
    const move = decisionMove(ticket, "cancel", { ...context, workflow });
    expect(move).toEqual({
      allowed: false,
      reasons: [
        { code: "no_transition", message: "the workflow has no cancelled state to move DASH-1 to" },
      ],
    });
  });
});
