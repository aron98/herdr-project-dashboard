import { describe, expect, test } from "bun:test";
import type { ReviewSubmission } from "../model/review.ts";
import type { Run } from "../model/run.ts";
import { DEFAULT_WORKFLOW } from "../workflow/default.ts";
import {
  checkReviewSubmission,
  completeReview,
  nextReviewRound,
  type ReviewRecord,
  reviewNeeded,
  reviewProfile,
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
