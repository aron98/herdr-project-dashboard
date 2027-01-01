/** What this engine can read of a data folder, by path and text (`readable.ts`). */
import { describe, expect, test } from "bun:test";
import { canRead } from "./readable.ts";

const TICKET =
  "---\nkey: DASH-1\ntype: task\ntitle: T\nstatus: todo\ncreated: 2026-12-01T10:00:00Z\nupdated: 2026-12-01T10:00:00Z\n---\nDo it.\n";
const SCHEDULE =
  "---\nid: nightly\ncron: 0 3 * * *\ntimezone: Europe/Berlin\nspawn_into: refined\ntemplate:\n  type: task\n  title: T\n---\nDo it.\n";
const PROJECT =
  'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\n';
const REVIEW = {
  ticket: "DASH-1",
  round: 1,
  run: "r_1",
  profile: "reviewer",
  base: "main@3f2c1a0",
  head: "board/DASH-1@9e8d7b6",
  verdict: "pass",
  risk: "low",
  criteria: [],
  findings: [],
  submitted: "2026-12-01T11:00:00Z",
};
const DECISION = {
  ticket: "DASH-1",
  number: 1,
  decision: "approve",
  round: 1,
  from: "human_review",
  to: "done",
  at: "2026-12-01T12:00:00Z",
};
const FIX = {
  ticket: "DASH-1",
  number: 1,
  reason: "conflict",
  pr: "https://github.com/example/dash/pull/1",
  head: "board/DASH-1@9e8d7b6",
  base: "main@3f2c1a0",
  checks: [],
  at: "2026-12-01T12:00:00Z",
};

/** Each file the engine reads: a text it can read, and one of a format it doesn't know. */
const FILES: Record<string, { reads: string; newer: string }> = {
  "projects/dash/project.toml": { reads: PROJECT, newer: `${PROJECT}[key]\nprefix = "DASH"\n` },
  "projects/dash/workflow.toml": {
    reads: "[layout]\ntodo = { x = 1, y = 2 }\n",
    newer: "[lanes]\ntodo = 1\n",
  },
  "projects/dash/key-counter": { reads: "12\n", newer: '{"tickets":12}\n' },
  "projects/dash/tickets/DASH-1.md": {
    reads: TICKET,
    newer: TICKET.replace("status: todo", "state: { id: todo }"),
  },
  "projects/dash/schedules/nightly.md": {
    reads: SCHEDULE,
    newer: SCHEDULE.replace("cron: 0 3 * * *", "at: nightly"),
  },
  "projects/dash/reviews/DASH-1/round-1.json": {
    reads: JSON.stringify(REVIEW),
    newer: JSON.stringify({ ...REVIEW, verdict: { result: "pass" } }),
  },
  "projects/dash/reviews/DASH-1/decision-1.json": {
    reads: JSON.stringify(DECISION),
    newer: JSON.stringify({ ...DECISION, decision: ["approve"] }),
  },
  "projects/dash/reviews/DASH-1/fix-1.json": {
    reads: JSON.stringify(FIX),
    newer: JSON.stringify({ ...FIX, checks: {} }),
  },
};

describe("canRead", () => {
  test.each(Object.entries(FILES))(
    "%s: a text it knows, not one of a newer format",
    (path, file) => {
      expect([canRead(path, file.reads), canRead(path, file.newer)]).toEqual([true, false]);
    },
  );

  test("a ticket or a schedule under another name than its own isn't loaded", () => {
    expect(canRead("projects/dash/tickets/DASH-9.md", TICKET)).toBe(false);
    expect(canRead("projects/dash/schedules/weekly.md", SCHEDULE)).toBe(false);
  });

  test("a draft that isn't one", () => {
    expect(canRead("projects/dash/drafts/2026-12-01-plan.json", "{}")).toBe(false);
    expect(canRead("projects/dash/drafts/2026-12-01-plan.json", "not JSON")).toBe(false);
  });

  test("a file the engine never reads is no problem", () => {
    for (const path of [
      "notes.md",
      "projects/dash/notes.md",
      "projects/dash/tickets/old/DASH-1.md",
      "projects/dash/reviews/DASH-1/notes.json",
      "elsewhere/projects/dash/project.toml",
    ]) {
      expect(canRead(path, "anything")).toBe(true);
    }
  });
});
