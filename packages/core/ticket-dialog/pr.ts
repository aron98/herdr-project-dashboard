/**
 * The ticket dialog's Pull request line (§3.1 Details) and the fix requests
 * on its Review tab (§3.1 Review, §8.5), shared by the ticket mod and the
 * web board's Ticket page (§3.4).
 */
import type { PrCheckState, PrMergeState, PrViewState, TicketPr } from "../model/pr.ts";
import type { FixRequest } from "../model/review.ts";
import { commitOf, shortTime } from "./ticket.ts";

/** A check's glyph (§3.1 Level 2): `✓` passing, `✕` failing, `…` pending. */
export const CHECK_GLYPHS: Readonly<Record<PrCheckState, string>> = Object.freeze({
  passing: "✓",
  failing: "✕",
  pending: "…",
});

/** How a line is coloured: fine, waiting, or wrong. */
export type PrTone = "ok" | "muted" | "bad";

/** A required check as the Pull request line lists it. */
export interface PrCheckLine {
  name: string;
  state: PrCheckState;
  glyph: string;
  url: string | null;
  tone: PrTone;
}

/** The Pull request line of the Details tab (§3.1). */
export interface PullRequestView {
  number: number;
  url: string;
  /** `#12`, for the link. */
  label: string;
  state: PrViewState;
  /** `draft`, `ready, auto-merge on`, `merged`, `closed`. */
  summary: string;
  /** Whether it can merge, in words; "" once merged or closed. */
  merge: string;
  mergeTone: PrTone;
  /** Its required checks. */
  checks: PrCheckLine[];
  /**
   * The checks that aren't required, in a few words ("2 other checks, 1
   * failing"), "" without any; or that the checks aren't known now.
   */
  others: string;
  /** When the engine last polled it ("polled 14:30"), or that it hasn't yet. */
  polled: string;
  /** The step on it that fails (`pr_failed`), or `null`. */
  error: string | null;
}

const TONES: Readonly<Record<PrCheckState, PrTone>> = {
  passing: "ok",
  pending: "muted",
  failing: "bad",
};

const MERGE_TEXT: Readonly<Record<PrMergeState, string>> = {
  mergeable: "mergeable",
  behind: "behind its base branch",
  conflict: "conflict with its base branch",
  draft: "a draft: the board marks it ready in human review",
  waiting: "waits for the board",
  blocked: "blocked",
  unknown: "mergeability not known yet",
};

/** Whether an answer of `GET /v1/tickets/:key` carries a pull request. */
function prOf(detail: unknown): TicketPr | null {
  const pr = (detail as { pr?: unknown } | null | undefined)?.pr;
  if (pr === null || typeof pr !== "object") return null;
  const p = pr as Partial<TicketPr>;
  return typeof p.number === "number" && typeof p.url === "string" ? (pr as TicketPr) : null;
}

/**
 * The ticket's pull request (`pr` of `GET /v1/tickets/:key`) as the Details
 * tab's Pull request line shows it: its link, draft or ready with
 * auto-merge, each required check with its state and link, its merge state
 * (and why it is blocked), when it was last polled, and a failing step.
 * `null` without a pull request.
 */
export function pullRequestView(detail: unknown): PullRequestView | null {
  const pr = prOf(detail);
  if (pr === null) return null;
  const open = pr.state === "draft" || pr.state === "ready";
  const summary =
    pr.state === "ready" && pr.auto_merge ? "ready, auto-merge on" : (pr.state as string);
  const checks = Array.isArray(pr.checks) ? pr.checks : [];
  const required = checks.filter((c) => c.required);
  const others = checks.filter((c) => !c.required);
  const failing = others.filter((c) => c.state === "failing").length;
  const pending = others.filter((c) => c.state === "pending").length;
  const otherParts = [
    `${others.length} other check${others.length === 1 ? "" : "s"}`,
    ...(failing > 0 ? [`${failing} failing`] : []),
    ...(pending > 0 ? [`${pending} pending`] : []),
  ];
  const merge = !open
    ? ""
    : pr.merge === "blocked" && pr.blocked_reason
      ? `blocked: ${pr.blocked_reason}`
      : pr.merge === "waiting" && pr.blocked_reason
        ? pr.blocked_reason
        : (MERGE_TEXT[pr.merge] ?? pr.merge);
  return {
    number: pr.number,
    url: pr.url,
    label: `#${pr.number}`,
    state: pr.state,
    summary,
    merge,
    mergeTone:
      pr.merge === "mergeable"
        ? "ok"
        : pr.merge === "conflict" || pr.merge === "blocked"
          ? "bad"
          : "muted",
    checks: required.map((c) => ({
      name: c.name,
      state: c.state,
      glyph: CHECK_GLYPHS[c.state] ?? "?",
      url: c.url ?? null,
      tone: TONES[c.state] ?? "muted",
    })),
    others:
      open && pr.checks === null && pr.polled_at
        ? "single checks not known right now"
        : others.length === 0
          ? ""
          : otherParts.join(", "),
    polled: pr.polled_at ? `polled ${shortTime(pr.polled_at)}` : "not polled yet",
    error: pr.error ?? null,
  };
}

/** A fix request as the Review tab lists it (§3.1, §8.5). */
export interface FixLine {
  number: number;
  when: string;
  /** "Failing checks: test, lint" or "Conflict with main". */
  what: string;
  /** The pull request's head it was taken at (a short commit). */
  head: string;
  /** The failing checks, with how they ended and their links. */
  checks: { name: string; conclusion: string; url: string | null }[];
}

/**
 * The fix requests from the pull request (`fixes` of `GET /v1/tickets/:key`),
 * the latest first.
 */
export function fixLines(detail: unknown): FixLine[] {
  const fixes = (detail as { fixes?: unknown } | null | undefined)?.fixes;
  if (!Array.isArray(fixes)) return [];
  return ([...fixes] as FixRequest[])
    .sort((a, b) => b.number - a.number)
    .map((f) => ({
      number: f.number,
      when: shortTime(f.at),
      what:
        f.reason === "conflict"
          ? `Conflict with ${f.base.split("@")[0] || "the base branch"}`
          : `Failing checks: ${f.checks.map((c) => c.name).join(", ") || "none named"}`,
      head: commitOf(f.head),
      checks: f.checks.map((c) => ({ name: c.name, conclusion: c.conclusion, url: c.url ?? null })),
    }));
}
