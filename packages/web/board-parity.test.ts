/**
 * The web board words cards as the board mod does (§3.4: "the same glyphs
 * and status colours as the mods"): its badges, dates, filter and progress
 * match `mods/board-view/board.js`. Outside `src/` so the root `tsconfig.json`
 * (with `allowJs`) checks it.
 */
import { describe, expect, test } from "bun:test";
import * as mod from "../../mods/board-view/board.js";
import * as web from "./src/board.ts";
import { card } from "./src/test-cards.ts";

const now = new Date(2026, 11, 3, 9, 0);

const CARDS = [
  card(),
  card({ node: "gpu-box", risk: "low" }),
  card({ risk: "med", due: "2026-12-24", not_before: "2026-12-10", deferred: true }),
  card({ risk: "high", due: "2026-11-01", overdue: true, no_criteria: true }),
  card({ node_warning: "node gpu-box unreachable", node: "gpu-box" }),
  card({ state: "done", due: "2026-11-01", node_warning: "x", no_criteria: true }),
  card({ state: "cancelled", node: "server" }),
  card({ not_before: "2026-12-03T14:30:00Z", deferred: true }),
  card({ due: "2027-01-05", labels: ["UI", "api"], type: "bug" }),
];

const URL = "https://github.com/example/dash/pull/7";
const PR_CARDS = [
  card(),
  card({ pr: { number: 7, url: URL, state: "draft", checks: null, merge: "unknown" } }),
  card({ pr: { number: 7, url: URL, state: "draft", checks: "passing", merge: "draft" } }),
  card({ pr: { number: 7, url: URL, state: "ready", checks: "passing", merge: "waiting" } }),
  card({ pr: { number: 7, url: URL, state: "ready", checks: "pending", merge: "blocked" } }),
  card({ pr: { number: 7, url: URL, state: "ready", checks: "failing", merge: "mergeable" } }),
  card({ pr: { number: 7, url: URL, state: "ready", checks: "passing", merge: "conflict" } }),
  card({ pr: { number: 7, url: URL, state: "merged", checks: "passing", merge: "unknown" } }),
  card({ pr: { number: 7, url: URL, state: "closed", checks: "failing", merge: "conflict" } }),
];

describe("the web board and the board mod agree", () => {
  test("on glyphs", () => {
    expect(web.GLYPHS).toEqual(mod.GLYPHS);
  });

  test("on badges", () => {
    for (const c of CARDS) {
      const mine = web.badges(c, now).map((b) => ({ text: b.text, colour: b.tone, tip: b.tip }));
      expect(mine).toEqual(mod.badges(c, now));
    }
  });

  test("on the pull request badge", () => {
    expect(web.CHECK_GLYPHS).toEqual(mod.CHECK_GLYPHS);
    for (const c of PR_CARDS) {
      const mine = web.prBadge(c);
      expect(
        mine === null ? null : { text: mine.text, colour: mine.tone, tip: mine.tip, url: mine.url },
      ).toEqual(mod.prBadge(c));
    }
  });

  test("on the issue badge", () => {
    const url = "https://github.com/example/dash/issues/12";
    for (const c of [
      card(),
      card({ issue: { number: 12, url, conflict: false } }),
      card({ issue: { number: 12, url, conflict: true } }),
    ]) {
      const mine = web.cardIssueBadge(c);
      expect(
        mine === null ? null : { text: mine.text, colour: mine.tone, tip: mine.tip, url: mine.url },
      ).toEqual(mod.cardIssueBadge(c));
    }
  });

  test("on the filter", () => {
    for (const text of ["", "pulse", "label:ui", "type:bug DASH", "LABEL:Api type:task", "x y"]) {
      const filter = web.parseFilter(text);
      expect(filter).toEqual(mod.parseFilter(text));
      for (const c of CARDS)
        expect(web.matchesFilter(c, filter)).toBe(mod.matchesFilter(c, filter));
    }
  });

  test("on progress and the lane ids", () => {
    for (const progress of [
      { done: 0, total: 0, percent: null },
      { done: 3, total: 7, percent: 42 },
    ]) {
      expect(web.progressText(progress)).toBe(mod.progressText(progress));
      expect(web.progressFill(progress)).toBe(mod.progressFill(progress));
    }
    expect(web.NO_PARENT).toBe(mod.NO_PARENT);
    expect(web.collapsedKey("dash")).toBe(mod.collapsedKey("dash"));
  });
});
