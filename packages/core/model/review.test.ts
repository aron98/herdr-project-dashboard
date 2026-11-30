import { describe, expect, test } from "bun:test";
import { enforceVerdict, passViolations, ReviewSchema, ReviewSubmissionSchema } from "./review.ts";

/** The example of §5.4. */
const example = {
  ticket: "DASH-42",
  round: 2,
  run: "r_01JDX",
  profile: "reviewer",
  base: "main@3f2c1a0",
  head: "board/DASH-42@9e8d7b6",
  verdict: "reject",
  risk: "med",
  criteria: [
    { text: "One row per project with progress, ⚑, ●, ⛔", met: true },
    {
      text: "Rows update within 2 s of a change",
      met: false,
      evidence: "The refresh only runs on a 10 s timer.",
    },
  ],
  findings: [
    {
      severity: "major",
      file: "mods/pulse/main.js",
      line: 88,
      title: "Polling instead of the event feed",
      detail: "…",
    },
  ],
  submitted: "2026-11-29T17:40:00Z",
};

describe("review", () => {
  test("accepts the spec's example", () => {
    expect(ReviewSchema.parse(example)).toEqual(example as never);
  });

  test.each([
    ["verdict", "maybe"],
    ["risk", "medium"],
    ["round", 0],
    ["findings", [{ severity: "critical", title: "x" }]],
    ["findings", [{ severity: "nit", title: "x", line: 0 }]],
    ["findings", [{ severity: "nit" }]],
    ["criteria", [{ text: "x" }]],
    ["criteria", [{ text: "  ", met: true }]],
    ["findings", [{ severity: "nit", title: " " }]],
    ["submitted", "today"],
  ])("rejects %s = %j", (field, value) => {
    expect(ReviewSchema.safeParse({ ...example, [field]: value }).success).toBe(false);
  });

  test("a submission needs only the reviewer's part", () => {
    const { verdict, risk, criteria, findings } = example;
    expect(ReviewSubmissionSchema.safeParse({ verdict, risk, criteria, findings }).success).toBe(
      true,
    );
    expect(ReviewSchema.safeParse({ verdict, risk, criteria, findings }).success).toBe(false);
  });
});

describe("enforceVerdict (§8.2)", () => {
  const clean = { verdict: "pass" as const, risk: "low" as const, criteria: [], findings: [] };

  test("keeps a valid pass and any reject", () => {
    expect(enforceVerdict(clean)).toEqual(clean);
    const reject = ReviewSchema.parse(example);
    expect(enforceVerdict(reject)).toBe(reject);
  });

  test("turns a pass with a blocker or major finding into a reject", () => {
    for (const severity of ["blocker", "major"] as const) {
      const result = enforceVerdict({ ...clean, findings: [{ severity, title: "Broken" }] });
      expect(result.verdict).toBe("reject");
      expect(result.verdict_note).toContain(`${severity} finding: Broken`);
    }
  });

  test("turns a pass with an unmet criterion into a reject", () => {
    const result = enforceVerdict({ ...clean, criteria: [{ text: "Fast", met: false }] });
    expect(result.verdict).toBe("reject");
    expect(result.verdict_note).toContain("criterion not met: Fast");
  });

  test("minor findings and nits don't block a pass", () => {
    const review = {
      ...clean,
      findings: [
        { severity: "minor" as const, title: "a" },
        { severity: "nit" as const, title: "b" },
      ],
    };
    expect(passViolations(review)).toEqual([]);
    expect(enforceVerdict(review).verdict).toBe("pass");
  });
});
