/**
 * The issue sync's mapping between a ticket and its GitHub issue (§14.3):
 * the hidden line, the board's label prefixes, and each synced field as the
 * issue shows it. Pure: the engine reads and writes the issues.
 */
import { withCommentsHeadingsEscaped, withoutCommentsSection } from "../discovery/index.ts";
import {
  DEFAULT_PRIORITY,
  NODE_LABEL_PREFIX,
  RISKS,
  type Risk,
  type SyncStatusMode,
  TICKET_TYPES,
  type Ticket,
  type TicketType,
  type Workflow,
} from "../model/index.ts";

// ── The hidden line (§14.3) ──────────────────────────────────────────────────

const HIDDEN_LINE = /^<!-- herdr-board: ([A-Z][A-Z0-9]*-[1-9][0-9]*) -->$/;

/** The hidden last line of an issue's body that names its ticket: `<!-- herdr-board: DASH-42 -->`. */
export function hiddenLine(key: string): string {
  return `<!-- herdr-board: ${key} -->`;
}

/**
 * An issue's body split into the text the ticket mirrors and the key its
 * hidden last line names, if it has one. Trailing blank lines before the
 * hidden line go with it.
 */
export function splitHiddenLine(issueBody: string | null | undefined): {
  body: string;
  key?: string;
} {
  const text = (issueBody ?? "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  let last = lines.length - 1;
  while (last >= 0 && (lines[last] as string).trim() === "") last--;
  const match = last >= 0 ? HIDDEN_LINE.exec((lines[last] as string).trim()) : null;
  if (!match) return { body: text };
  const body = lines.slice(0, last).join("\n").replace(/\n+$/, "");
  return { body: body === "" ? "" : `${body}\n`, key: match[1] as string };
}

/** An issue body: the mirrored text, then a blank line and the hidden line. */
export function withHiddenLine(body: string, key: string): string {
  const text = splitHiddenLine(body).body.replace(/\n+$/, "");
  return text === "" ? hiddenLine(key) : `${text}\n\n${hiddenLine(key)}`;
}

/**
 * The text of an issue's body as a ticket's body (§14.3): without its hidden
 * line, and with any `## Comments` heading escaped, so an issue's body never
 * makes entries in the ticket's `## Comments` section (§14.4).
 */
export function issueBodyText(issueBody: string | null | undefined): string {
  return withCommentsHeadingsEscaped(splitHiddenLine(issueBody).body);
}

/** What an issue's body mirrors of a ticket's: its body without `## Comments` (§14.3). */
export function mirroredBody(ticketBody: string): string {
  const body = withoutCommentsSection(ticketBody).replace(/\n+$/, "");
  return body === "" ? "" : `${body}\n`;
}

// ── Labels (§14.3) ───────────────────────────────────────────────────────────

/** The label prefixes that are the board's in a linked project (§14.3), each a field. */
export const SYNC_LABEL_PREFIXES = {
  type: "type:",
  priority: "priority:",
  risk: "risk:",
  status: "status:",
} as const;
export type PrefixedField = keyof typeof SYNC_LABEL_PREFIXES;

/** The field a label is the value of, if it has one of the board's prefixes. */
export function prefixedField(label: string): PrefixedField | undefined {
  for (const [field, prefix] of Object.entries(SYNC_LABEL_PREFIXES)) {
    if (label.startsWith(prefix)) return field as PrefixedField;
  }
  return undefined;
}

/**
 * Whether a ticket's label goes to its issue: not a `node:` label, which
 * names the person's machines, nor one with the board's prefixes, which
 * stay local (§14.3).
 */
export function isSyncedLabel(label: string): boolean {
  return !label.startsWith(NODE_LABEL_PREFIX) && prefixedField(label) === undefined;
}

// ── A ticket's fields as the issue shows them ───────────────────────────────

/** The synced fields compared field by field (§14.5). */
export const SYNCED_FIELDS = [
  "title",
  "body",
  "type",
  "labels",
  "priority",
  "risk",
  "status",
] as const;
export type SyncedField = (typeof SYNCED_FIELDS)[number];

/**
 * An issue's synced values, as GitHub carries them: each prefixed field as
 * the issue's labels with its prefix (and, for `type`, its issue type first;
 * for `status`, `open` or `closed:<reason>` first, then the `status:`
 * label or `project:<option>`), sorted, so two sets compare as strings.
 */
export interface IssueValues {
  title: string;
  /** Without the hidden line. */
  body: string;
  /** The labels without the board's prefixes or `node:`, sorted. */
  labels: string[];
  type: string[];
  priority: string[];
  risk: string[];
  status: string[];
}

/** What the sync needs of the repository it writes to. */
export interface SyncTarget {
  /** How the ticket's state shows on the issue (§14.3). */
  status: SyncStatusMode;
  /** The repository's issue types (its organization's), by name; empty for a person's repository. */
  issueTypes: readonly string[];
}

/** An issue's open or closed state, as `status` values begin. */
export type IssueState = "open" | "closed:completed" | "closed:not_planned";

/** The issue type of a ticket type, when the repository has it (by name, any case). */
export function issueTypeOf(type: TicketType, issueTypes: readonly string[]): string | undefined {
  return issueTypes.find((name) => name.toLowerCase() === type);
}

/** The ticket type an issue type names, if any (`Epic`, `Story`, `Task`, `Bug`, any case). */
export function ticketTypeOfIssueType(name: string | null | undefined): TicketType | undefined {
  const lower = name?.toLowerCase();
  return (TICKET_TYPES as readonly string[]).includes(lower ?? "")
    ? (lower as TicketType)
    : undefined;
}

/** The open or closed state of an issue for a ticket in `status` (§14.3). */
export function issueStateOf(workflow: Pick<Workflow, "states">, status: string): IssueState {
  const category = workflow.states.find((s) => s.id === status)?.category;
  if (category === "done") return "closed:completed";
  if (category === "cancelled") return "closed:not_planned";
  return "open";
}

/** The name a state has as a project field's option (§14.3). */
export function stateOptionName(workflow: Pick<Workflow, "states">, status: string): string {
  return workflow.states.find((s) => s.id === status)?.name ?? status;
}

/** The ticket's fields as its issue would show them (§14.3). */
export function issueValuesOf(
  ticket: Pick<Ticket, "title" | "body" | "type" | "labels" | "priority" | "risk" | "status">,
  workflow: Pick<Workflow, "states">,
  target: SyncTarget,
): IssueValues {
  const issueType = issueTypeOf(ticket.type, target.issueTypes);
  const priority = ticket.priority ?? DEFAULT_PRIORITY;
  const status: string[] = [issueStateOf(workflow, ticket.status)];
  if (target.status === "label") status.push(`status:${ticket.status}`);
  if (target.status === "project")
    status.push(`project:${stateOptionName(workflow, ticket.status)}`);
  return {
    title: ticket.title,
    body: mirroredBody(ticket.body),
    labels: sortedSet((ticket.labels ?? []).filter(isSyncedLabel)),
    type: issueType !== undefined ? [issueType] : [`type:${ticket.type}`],
    priority: priority === DEFAULT_PRIORITY ? [] : [`priority:${priority}`],
    risk: ticket.risk ? [`risk:${ticket.risk}`] : [],
    status,
  };
}

/** What the sync reads of an issue (§14.5, §14.6). */
export interface IssueSnapshot {
  number: number;
  title: string;
  /** As on GitHub, with its hidden line if it has one. */
  body: string;
  state: "open" | "closed";
  /** GitHub's `state_reason`: `completed`, `not_planned`, `reopened`, … */
  state_reason: string | null;
  labels: readonly string[];
  /** The issue type's name; `null` without one. */
  issue_type: string | null;
  /** Under `status = "project"`: the project field's option; `null` without an item or a value. */
  status_field?: string | null;
}

/** An issue's synced values (§14.3), the board's view of what GitHub carries. */
export function issueValues(issue: IssueSnapshot, target: Pick<SyncTarget, "status">): IssueValues {
  const prefixed = (field: PrefixedField) =>
    sortedSet(issue.labels.filter((l) => prefixedField(l) === field));
  const state: IssueState =
    issue.state === "open"
      ? "open"
      : issue.state_reason === "not_planned"
        ? "closed:not_planned"
        : "closed:completed";
  const status: string[] = [state];
  if (target.status === "label") status.push(...prefixed("status"));
  if (target.status === "project" && issue.status_field != null) {
    status.push(`project:${issue.status_field}`);
  }
  return {
    title: issue.title,
    body: issueBodyText(issue.body),
    labels: sortedSet(issue.labels.filter(isSyncedLabel)),
    type: [...(issue.issue_type ? [issue.issue_type] : []), ...prefixed("type")],
    priority: prefixed("priority"),
    risk: prefixed("risk"),
    status,
  };
}

/** Whether two values of a field are the same. */
export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function sortedSet(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

// ── Taking an issue's values (§14.5, §14.6) ─────────────────────────────────

/** Who set what on an issue, from its timeline (§14.5). */
export interface IssueProvenance {
  /** Who added each of the issue's labels last; `null` when the timeline doesn't say. */
  labelActors: Readonly<Record<string, string | null>>;
  /** Who set its issue type last; `null` when the timeline doesn't say. */
  issueTypeActor: string | null;
}

/** The values of a new ticket made from an issue; `type` is `null` for an untyped issue. */
export interface TakenFields {
  title: string;
  body: string;
  type: TicketType | null;
  labels: string[];
  priority: number;
  risk: Risk | null;
}

/**
 * The fields a new issue gives its ticket (§14.5): title and body from
 * anyone (the ticket starts in triage); its issue type and labels, the
 * board's prefixed ones included, only where `ours` says their timeline
 * event's actor is one of `people` or the App. A prefix with two labels,
 * or a value that isn't valid, gives nothing.
 */
export function takenFields(
  issue: IssueSnapshot,
  provenance: IssueProvenance,
  ours: (login: string | null) => boolean,
): TakenFields {
  const labels = issue.labels.filter((l) => ours(provenance.labelActors[l] ?? null));
  const single = (field: PrefixedField): string | undefined => {
    const all = issue.labels.filter((l) => prefixedField(l) === field);
    const mine = labels.filter((l) => prefixedField(l) === field);
    if (all.length !== 1 || mine.length !== 1) return undefined;
    return (mine[0] as string).slice(SYNC_LABEL_PREFIXES[field].length);
  };
  let type: TicketType | null = null;
  const fromIssueType = ticketTypeOfIssueType(issue.issue_type);
  if (fromIssueType && ours(provenance.issueTypeActor)) type = fromIssueType;
  else {
    const label = single("type");
    if (label && (TICKET_TYPES as readonly string[]).includes(label)) type = label as TicketType;
  }
  const priorityText = single("priority");
  const priority = priorityText && /^[1-4]$/.test(priorityText) ? Number(priorityText) : undefined;
  const riskText = single("risk");
  const risk =
    riskText && (RISKS as readonly string[]).includes(riskText) ? (riskText as Risk) : null;
  return {
    title: issue.title,
    body: issueBodyText(issue.body),
    type,
    labels: sortedSet(labels.filter(isSyncedLabel)),
    priority: priority ?? DEFAULT_PRIORITY,
    risk,
  };
}

/**
 * Whether an issue's hidden line is trusted (§14.3): the App or one of
 * `people` wrote the body as it stands. `lastEditor` is the body's last
 * editor, `undefined` when it was never edited (`null` for a deleted account).
 */
export function hiddenLineTrusted(
  author: string | null,
  lastEditor: string | null | undefined,
  ours: (login: string | null) => boolean,
): boolean {
  return lastEditor === undefined ? ours(author) : ours(lastEditor);
}

/**
 * Whether someone other than the App or `people` had a hand in an issue's
 * body as far as GitHub tells (§14.7): its author, or any editor. An issue
 * without details counts as theirs, and so does one with more edits than were
 * read (`editsSince` isn't `""`).
 */
export function bodyFromOutside(
  details:
    | {
        author: string | null;
        lastEditor: string | null | undefined;
        history: { edits: readonly { editor: string | null }[]; editsSince: string | null };
      }
    | undefined,
  ours: (login: string | null) => boolean,
): boolean {
  if (!details) return true;
  const { author, lastEditor, history } = details;
  return (
    !ours(author) ||
    (lastEditor !== undefined && !ours(lastEditor)) ||
    history.edits.some((e) => !ours(e.editor)) ||
    history.editsSince !== ""
  );
}

/**
 * A matcher for "the App or one of `people`" (§14.5): GitHub logins ignore
 * case, and the App acts as `<slug>[bot]` (REST) or `<slug>` (GraphQL).
 */
export function oursMatcher(
  people: readonly string[],
  appSlug: string | undefined,
): (login: string | null) => boolean {
  const known = new Set(people.map((p) => p.toLowerCase()));
  if (appSlug) {
    known.add(appSlug.toLowerCase());
    known.add(`${appSlug.toLowerCase()}[bot]`);
  }
  return (login) => login !== null && known.has(login.toLowerCase());
}
