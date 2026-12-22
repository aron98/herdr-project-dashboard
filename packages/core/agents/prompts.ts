/**
 * Prompt templates (§7.7, §12.3): markdown with `{{placeholder}}`s, rendered
 * into the task a run's agent gets.
 */
import type { CriterionResult, Finding, FixRequest, RunKind } from "../model/index.ts";

/** Every placeholder a template may use (§12.3). */
export const PROMPT_PLACEHOLDERS = [
  "ticket.key",
  "ticket.title",
  "ticket.file",
  "project.name",
  "review.findings",
  "human.comment",
  "handoff",
  "pr.fix",
  "board.submit",
] as const;
export type PromptPlaceholder = (typeof PROMPT_PLACEHOLDERS)[number];
export type PromptValues = Record<PromptPlaceholder, string>;

/** Where the engine writes the run's task file in the worktree (§7.5). */
export const TICKET_FILE = ".board/ticket.md";
/** A planning run has no ticket: its task file holds the person's prompt (§9.1). */
export const REQUEST_FILE = ".board/request.md";

/** `{{ name }}`, spaces inside the braces allowed. */
const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;

export interface TemplateIssue {
  /** 1-based. */
  line: number;
  message: string;
}

export class TemplateError extends Error {
  override readonly name = "TemplateError";
  constructor(
    readonly issues: TemplateIssue[],
    source?: string,
  ) {
    const where = source ? `${source}: ` : "";
    super(issues.map((issue) => `${where}line ${issue.line}: ${issue.message}`).join("\n"));
  }
}

function isPlaceholder(name: string): name is PromptPlaceholder {
  return (PROMPT_PLACEHOLDERS as readonly string[]).includes(name);
}

/** What is wrong with a template: unknown placeholders. Empty when it renders. */
export function checkTemplate(template: string): TemplateIssue[] {
  const issues: TemplateIssue[] = [];
  for (const match of template.matchAll(PLACEHOLDER)) {
    const name = match[1] ?? "";
    if (isPlaceholder(name)) continue;
    const line = template.slice(0, match.index).split("\n").length;
    issues.push({
      line,
      message: `unknown placeholder {{${name}}} (known: ${PROMPT_PLACEHOLDERS.join(", ")})`,
    });
  }
  return issues;
}

/**
 * Renders a template. Values are put in once and never read as placeholders
 * themselves, so a ticket title like `{{board.submit}}` stays text. Throws a
 * {@link TemplateError} for unknown placeholders.
 *
 * Only what the template itself leaves is tidied, never a value's text: a
 * template line that holds placeholders and renders blank (every value on it
 * empty) is dropped, with the one blank line it would leave. That is a blank
 * line right after it when the text before it is blank or the start, or the
 * blank line before it when it was the last line. Everything else, including
 * the template's own extra blank lines, its leading and trailing blank lines
 * and its final newline, stays as it is.
 */
export function renderTemplate(template: string, values: PromptValues, source?: string): string {
  const issues = checkTemplate(template);
  if (issues.length > 0) throw new TemplateError(issues, source);
  const finalNewline = template.endsWith("\n");
  const lines = (finalNewline ? template.slice(0, -1) : template).split("\n");
  const out: string[] = [];
  // Whether dropped lines sit between the last kept line and this one, and
  // their blank line hasn't been taken yet.
  let dropped = false;
  const lastBlank = () => out.length === 0 || out[out.length - 1]?.trim() === "";
  for (const line of lines) {
    const hasPlaceholder = line.search(PLACEHOLDER) !== -1;
    const rendered = line.replace(
      PLACEHOLDER,
      (_, name: string) => values[name as PromptPlaceholder],
    );
    if (hasPlaceholder && rendered.trim() === "") {
      dropped = true;
      continue;
    }
    if (dropped && line.trim() === "" && lastBlank()) {
      dropped = false;
      continue;
    }
    dropped = false;
    out.push(rendered);
  }
  if (dropped && out.length > 0 && lastBlank()) out.pop();
  const text = out.join("\n");
  return finalNewline && out.length > 0 ? `${text}\n` : text;
}

// ── Values ────────────────────────────────────────────────────────────────────

/** The exact command an agent submits its work with (`{{board.submit}}`). */
export function submitCommand(kind: RunKind, key: string | null): string {
  switch (kind) {
    case "implement":
      return `board submit ${key} --summary "<one line>"`;
    case "review":
      return `board review submit ${key} --file review.json`;
    case "plan":
      return "board draft submit --file draft.json";
  }
}

/** What a review round left for the rework run (§8.3). */
export interface ReviewFeedback {
  round: number;
  findings: readonly Finding[];
  criteria: readonly CriterionResult[];
}

/** Indents every line after the first, so it stays inside a list item. */
function continued(text: string, indent = "  "): string {
  return text.trim().split("\n").join(`\n${indent}`);
}

/**
 * `{{review.findings}}`: the latest review's findings and unmet criteria as a
 * markdown section with its own heading; empty without a review or when it
 * found nothing.
 */
export function reviewFindingsText(review: ReviewFeedback | undefined): string {
  if (!review) return "";
  const unmet = review.criteria.filter((criterion) => !criterion.met);
  if (review.findings.length === 0 && unmet.length === 0) return "";
  const lines = [`## Review findings (round ${review.round})`, ""];
  for (const finding of review.findings) {
    const where = finding.file
      ? ` \`${finding.file}${finding.line === undefined ? "" : `:${finding.line}`}\``
      : "";
    lines.push(`- **${finding.severity}**${where}: ${continued(finding.title)}`);
    if (finding.detail?.trim()) lines.push(`  ${continued(finding.detail)}`);
  }
  for (const criterion of unmet) {
    lines.push(`- **criterion not met**: ${continued(criterion.text)}`);
    if (criterion.evidence?.trim()) lines.push(`  ${continued(criterion.evidence)}`);
  }
  return lines.join("\n");
}

/** The run a hand-off took over from (§7.11): the account and model it used. */
export interface Handoff {
  account: string;
  model?: string | undefined;
}

/**
 * `{{handoff}}`, and the same section in `.board/ticket.md`: the hand-off
 * note of a run that took over from one that stopped at a usage limit
 * (§7.11): which account and model that run used and, for an
 * implementation run, that its work is in the worktree, to continue rather
 * than start over; a review run reviews afresh. Nothing of the old agent's
 * transcript. Empty without a hand-off.
 */
export function handoffText(
  kind: RunKind,
  key: string | null,
  handoff: Handoff | undefined,
): string {
  if (!handoff) return "";
  const used = `the account \`${handoff.account}\`${
    handoff.model ? ` with the model \`${handoff.model}\`` : ""
  }`;
  const stopped = `An earlier run of this ${kind === "plan" ? "request" : "ticket"} on another account stopped at a usage limit before it finished. It used ${used}.`;
  const lines = ["## Hand-off", "", stopped, ""];
  switch (kind) {
    case "implement":
      lines.push(
        `Its work is in this worktree: the commits on \`board/${key}\` beyond the base, and any uncommitted changes (\`git status\` shows them). Continue from there rather than starting over.`,
      );
      break;
    case "review":
      lines.push(
        "Its review was never submitted. Review the work afresh, from the start: nothing of it is left for you.",
      );
      break;
    case "plan":
      lines.push("Its draft was never submitted. Plan the request from the start.");
      break;
  }
  return lines.join("\n");
}

/**
 * `{{human.comment}}`: the person's comment from "Request changes" (§8.4) as
 * a quoted markdown section with its own heading; empty without one.
 */
export function humanCommentText(comment: string | undefined): string {
  if (!comment?.trim()) return "";
  const quoted = comment
    .trim()
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"));
  return ["## Requested changes", "", ...quoted].join("\n");
}

/** The branch of a `<branch>@<commit>` reference (all of it without a commit). */
function branchOfRef(reference: string): string {
  const at = reference.lastIndexOf("@");
  return at < 0 ? reference : reference.slice(0, at);
}

/** A code fence longer than any run of backticks in `text`, so it can't close early. */
function fenced(text: string, info = "text"): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${info}\n${text.replace(/\n+$/, "")}\n${fence}`;
}

/**
 * `{{pr.fix}}`, and the fix request's section of `.board/ticket.md` (§8.5,
 * §12.3): the failing required checks with their links, output and logs, or
 * the rebase onto `origin/<base_branch>` to make, under their own heading;
 * empty without a fix request.
 */
export function prFixText(
  fix: Pick<FixRequest, "ticket" | "reason" | "pr" | "head" | "base" | "checks"> | undefined,
): string {
  if (!fix) return "";
  const branch = branchOfRef(fix.head);
  const base = branchOfRef(fix.base);
  const lines = ["## Fix requested by the pull request", ""];
  if (fix.reason === "conflict") {
    lines.push(
      `The pull request ${fix.pr} has conflicts with \`${base}\`, so it can't merge.`,
      "",
      `Rebase \`${branch}\` onto \`origin/${base}\`, resolve the conflicts, run the tests, then submit.`,
    );
    return lines.join("\n");
  }
  lines.push(
    `The pull request ${fix.pr} can't merge: ${
      fix.checks.length === 1 ? "a required check" : "required checks"
    } failed at \`${fix.head}\`.`,
  );
  for (const check of fix.checks) {
    lines.push("", `### ${check.name} (${check.conclusion})`);
    if (check.url) lines.push("", check.url);
    if (check.output?.trim()) lines.push("", fenced(check.output.trim()));
    if (check.log?.trim()) lines.push("", "The last lines of its log:", "", fenced(check.log));
  }
  lines.push("", "Fix what makes them fail, run the tests, then submit.");
  return lines.join("\n");
}

export interface PromptContext {
  kind: RunKind;
  /** `null` for a planning run. */
  ticket: { key: string; title: string } | null;
  project: { name: string };
  review?: ReviewFeedback;
  comment?: string;
  /** For a run that took over from one that hit a usage limit (§7.11). */
  handoff?: Handoff;
  /** The pull request's fix request the run works on (§8.5). */
  fix?: Pick<FixRequest, "ticket" | "reason" | "pr" | "head" | "base" | "checks">;
}

/** The values of every placeholder for one run. */
export function promptValues(context: PromptContext): PromptValues {
  const { ticket } = context;
  return {
    "ticket.key": ticket?.key ?? "",
    // A title is one line; a stray line break mustn't start a markdown block.
    "ticket.title": ticket?.title.replace(/\s*\n\s*/g, " ") ?? "",
    "ticket.file": context.kind === "plan" ? REQUEST_FILE : TICKET_FILE,
    "project.name": context.project.name,
    "review.findings": reviewFindingsText(context.review),
    "human.comment": humanCommentText(context.comment),
    handoff: handoffText(context.kind, context.ticket?.key ?? null, context.handoff),
    "pr.fix": prFixText(context.fix),
    "board.submit": submitCommand(context.kind, ticket?.key ?? null),
  };
}
