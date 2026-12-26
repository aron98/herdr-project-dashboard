/**
 * Discovered tickets (§9.2): tickets an agent run finds while it works and
 * reports with `board ticket new --discovered-from <KEY>`. They start in
 * triage, a probable duplicate becomes a comment on the open ticket it
 * duplicates, and one run may discover at most `max_discovered_per_run`.
 */
import { CONFIG_DEFAULTS } from "../model/config.ts";
import type { Ticket } from "../model/ticket.ts";
import type { Workflow } from "../model/workflow.ts";

/**
 * A title reduced to what decides a duplicate: Unicode compatibility forms
 * folded (NFKC), lower case, and every run of characters that aren't letters
 * or digits a single space, trimmed. "Fix: the  Login-page!" and "fix the
 * login page" are the same.
 */
export function normaliseTitle(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** What {@link findDuplicate} needs of a ticket. */
export interface DiscoveryTicket {
  key: string;
  title: string;
  status: string;
}

/**
 * The open ticket of the project whose normalised title is the same as
 * `title`'s, if any: a probable duplicate (§9.2). A ticket is open unless its
 * state is a `done` or `cancelled` one; a ticket in a state the workflow
 * doesn't have counts as open. The lowest key wins when several match. A
 * title that normalises to nothing matches nothing.
 */
export function findDuplicate<T extends DiscoveryTicket>(
  tickets: readonly T[],
  workflow: Pick<Workflow, "states">,
  title: string,
): T | undefined {
  const wanted = normaliseTitle(title);
  if (wanted === "") return undefined;
  const closed = new Set(
    workflow.states
      .filter((s) => s.category === "done" || s.category === "cancelled")
      .map((s) => s.id),
  );
  return tickets
    .filter((t) => !closed.has(t.status) && normaliseTitle(t.title) === wanted)
    .sort((a, b) => keyNumber(a.key) - keyNumber(b.key))[0];
}

function keyNumber(key: string): number {
  return Number(key.slice(key.lastIndexOf("-") + 1));
}

/**
 * The state a discovered ticket starts in, whatever the request says: the
 * first `todo` state whose `on_enter` has `notify` (`triage` in the default
 * workflow, §6.4), so the person sees it in the inbox, else the first `todo`
 * state. `undefined` for a workflow without `todo` states.
 */
export function discoveryState(workflow: Pick<Workflow, "states">): string | undefined {
  const todo = workflow.states.filter((s) => s.category === "todo");
  const notifying = todo.find((s) => (s.on_enter ?? []).some((e) => e.effect === "notify"));
  return (notifying ?? todo[0])?.id;
}

/**
 * Whether a ticket was made of an issue someone outside `[sync] people` wrote
 * and the person hasn't accepted it. Until then no agent runs it or reads its
 * body (§14.7). It goes by what the ticket records, never by its state, which
 * `--into`, the sync and a workflow change set too.
 */
export function awaitsAcceptance(ticket: { from_outside?: unknown }): boolean {
  return ticket.from_outside === "waiting" || ticket.from_outside === "unknown";
}

/** Why a ticket that {@link awaitsAcceptance} has no run. */
export const ACCEPTANCE_WAIT =
  "someone outside [sync] people wrote it on GitHub: read it, then move it or accept it";

/** `ticket` with the person's acceptance recorded, if it waited for it. */
export function accepted(ticket: Ticket): Ticket {
  return awaitsAcceptance(ticket) ? { ...ticket, from_outside: "accepted" } : ticket;
}

/**
 * `moved`, a ticket the person themselves just moved on the board: that
 * accepts it (§14.7), unless they cancelled it.
 */
export function acceptedByMove(moved: Ticket, workflow: Pick<Workflow, "states">): Ticket {
  const category = workflow.states.find((s) => s.id === moved.status)?.category;
  return category === "cancelled" ? moved : accepted(moved);
}

/** What {@link discoveredByRun} needs of a run. */
export interface DiscoveryRun {
  ticket: string | null;
  started_at: string;
}

/**
 * The tickets a run has discovered: those that name the run's ticket as
 * `discovered_from` and were created since the run started. Only one run of
 * a ticket is unfinished at a time and only a run creates discovered
 * tickets, so these are the run's own; counting them from the tickets keeps
 * the count right across an engine restart. Duplicates turned into comments
 * created no ticket and don't count.
 */
export function discoveredByRun(
  tickets: readonly { discovered_from?: string | null | undefined; created: string }[],
  run: DiscoveryRun,
): number {
  if (run.ticket === null) return 0;
  const since = Date.parse(run.started_at);
  return tickets.filter((t) => t.discovered_from === run.ticket && Date.parse(t.created) >= since)
    .length;
}

/** `max_discovered_per_run` of a project (§12.2), else the global one (§12.1), else 5. */
export function maxDiscoveredPerRun(
  project: { max_discovered_per_run?: number | undefined } | undefined,
  global: { max_discovered_per_run?: number | undefined } | undefined,
): number {
  return (
    project?.max_discovered_per_run ??
    global?.max_discovered_per_run ??
    CONFIG_DEFAULTS.max_discovered_per_run
  );
}

/** One comment for {@link withDiscoveryComment}. */
export interface DiscoveryComment {
  /** When it was added, an ISO date-time. */
  at: string;
  /** The run that discovered it. */
  run: string;
  /** The ticket the run was working on. */
  from: string;
  /** The discovered ticket's title and body. */
  title: string;
  body: string;
}

const COMMENTS_HEADING = /^ {0,3}##[ \t]+comments[ \t]*#*[ \t]*$/i;
/** A level-1 or level-2 ATX heading: what ends the `## Comments` section. */
const SECTION_HEADING = /^ {0,3}#{1,2}(?:[ \t]|$)/;
/** Any indent, so a fence nested under a list item counts too (as §5.2's checklist reads them). */
const FENCE = /^[ \t]*(`{3,}|~{3,})/;
/** A closing fence carries no info string (CommonMark). */
const CLOSING_FENCE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

/**
 * Where a body's comments go: the line index of its `## Comments` heading
 * and of the heading that ends that section (the body's length when none
 * does), headings inside fenced code blocks aside; `comments` is undefined
 * when the body has no such heading. `open` is the fence still open at the
 * end of the body, if any.
 */
export function commentsSection(lines: readonly string[]): {
  comments: number | undefined;
  end: number;
  open: string | undefined;
} {
  let fence: string | undefined;
  let comments: number | undefined;
  let end = lines.length;
  for (const [i, line] of lines.entries()) {
    if (fence !== undefined) {
      const closing = CLOSING_FENCE.exec(line)?.[1];
      if (closing && closing[0] === fence[0] && closing.length >= fence.length) fence = undefined;
      continue;
    }
    const opening = FENCE.exec(line)?.[1];
    if (opening) {
      fence = opening;
      continue;
    }
    if (comments === undefined) {
      if (COMMENTS_HEADING.test(line)) comments = i;
    } else if (end === lines.length && SECTION_HEADING.test(line)) {
      end = i;
    }
  }
  return { comments, end, open: fence };
}

/**
 * A ticket's body without its `## Comments` section (§9.2): what an issue's
 * body mirrors (§14.3). Text after the section (a later heading) stays.
 */
export function withoutCommentsSection(body: string): string {
  const lines = body.split("\n");
  const section = commentsSection(lines);
  if (section.comments === undefined) return body;
  const kept = [...lines.slice(0, section.comments), ...lines.slice(section.end)];
  return kept.join("\n").replace(/\n+$/, body.endsWith("\n") ? "\n" : "");
}

/**
 * Text from outside the board (an issue's body, §14.3) as a ticket's body:
 * every `## Comments` heading outside fenced code blocks is escaped
 * (`\## Comments`), so the text can't start the ticket's `## Comments`
 * section (§9.2) or add entries to it, and no agent or reviewer reads it as
 * a comment (§14.4); a fence left open is closed. It reads the same, and
 * escaping it again changes nothing.
 */
export function withCommentsHeadingsEscaped(text: string): string {
  const lines = text.split("\n");
  let fence: string | undefined;
  for (const [i, line] of lines.entries()) {
    if (fence !== undefined) {
      const closing = CLOSING_FENCE.exec(line)?.[1];
      if (closing && closing[0] === fence[0] && closing.length >= fence.length) fence = undefined;
      continue;
    }
    const opening = FENCE.exec(line)?.[1];
    if (opening) fence = opening;
    else if (COMMENTS_HEADING.test(line)) lines[i] = line.replace(/^( {0,3})#/, "$1\\#");
  }
  // A fence left open would run on over the section the board adds after it.
  if (fence !== undefined) {
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    lines.push(fence, "");
  }
  return lines.join("\n");
}

/**
 * A ticket's body with a probable duplicate added as a comment (§9.2): an
 * entry at the end of its `## Comments` section, which is added at the end
 * of the body if the body has none. A heading inside a fenced code block
 * doesn't count, and an entry goes before the section that follows
 * `## Comments`, if one does. The discovered title and body are quoted
 * (`> `), so no heading, checklist item or fence in them changes the
 * ticket's own sections; the level-2 heading ends the
 * `## Acceptance criteria` checklist before the entries (§5.2).
 */
export function withDiscoveryComment(body: string, comment: DiscoveryComment): string {
  const text = comment.body.replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, "");
  return withCommentEntry(
    body,
    // The hidden id keeps a linked project's sync from posting it (§14.4).
    `### ${comment.at}: ${comment.from} (run ${comment.run}) ${boardRunMark(comment.run)}`,
    `**${oneLine(comment.title)}**${text === "" ? "" : `\n\n${text}`}`,
  );
}

/** The hidden end of the `###` line of an entry the engine writes for a run (§9.2, §14.4). */
export function boardRunMark(run: string): string {
  return `<!-- board-run: ${run} -->`;
}

/**
 * A ticket's body with an entry at the end of its `## Comments` section:
 * its `###` line, then `text` quoted with `> `, so nothing in it changes the
 * ticket's own sections. The section is added when the body has none.
 */
export function withCommentEntry(body: string, line: string, text: string): string {
  const entry = [line, "", ...quote(text)].join("\n");
  const source = body.replace(/\r\n?/g, "\n").split("\n");
  const section = commentsSection(source);
  if (section.comments !== undefined && section.end < source.length) {
    const before = source.slice(0, section.end).join("\n").replace(/\s+$/, "");
    const after = source.slice(section.end).join("\n").replace(/\s+$/, "");
    return `${before}\n\n${entry}\n\n${after}\n`;
  }
  let trimmed = body.replace(/\s+$/, "");
  // A fence left open runs to the end of the body: close it, so the entry
  // (and its heading) isn't code.
  if (section.open !== undefined) trimmed = `${trimmed}\n${section.open}`;
  const heading = section.comments !== undefined ? "" : "## Comments\n\n";
  return trimmed === "" ? `${heading}${entry}\n` : `${trimmed}\n\n${heading}${entry}\n`;
}

/** `text` quoted with `> `, line by line. */
export function quote(text: string): string[] {
  return text.split("\n").map((line) => (line === "" ? ">" : `> ${line}`));
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
