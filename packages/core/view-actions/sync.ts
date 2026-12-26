/**
 * The issue sync in the views (§3.1, §14): a project's Issue sync section
 * (its status, linking with a dry run first, Sync now, Unlink), a ticket's
 * Issue line, its waiting conflicts, and Accept on a ticket made of an
 * outsider's issue (§14.7).
 */
import { awaitsAcceptance } from "../discovery/acceptance.ts";
import type { SyncDirection, SyncStatusMode } from "../model/config.ts";
import type { InboxConflict, InboxKind } from "../model/inbox.ts";
import type { ExternalRef } from "../model/ticket.ts";
import { type DiffLine, diffLines } from "../sync/diff.ts";
import { isSyncedLabel } from "../sync/labels.ts";
import { shortTime } from "../ticket-dialog/ticket.ts";
import { codeOf, detailsOf, type FormProblems, formProblems, messageOf } from "./refusal.ts";

export type { DiffLine };

/** `GET /v1/projects/:slug/sync`'s `sync` (§13.3). */
export interface SyncStatusView {
  linked: boolean;
  settings: {
    repo: string;
    direction: SyncDirection;
    status: SyncStatusMode;
    project?: string;
    people: string[];
    comments: boolean;
    export_closed: boolean;
  } | null;
  state: "off" | "linking" | "idle" | "syncing" | "waiting" | "failing";
  error?: string;
  retry_at?: string;
  progress: { imported: number; exported: number; total: number } | null;
  last_poll: string | null;
  next_poll: string | null;
  tickets: number;
  conflicts: number;
  invalid?: number;
  refused: { ticket: string; issues: number[]; reason: string }[];
  missing?: { ticket: string; issue: number }[];
}

/** What a link would do: the dry run's `would` (§13.3). */
export interface LinkWouldView {
  import: number;
  export: number;
  match: number;
  refused: { ticket: string; issues: number[]; reason: string }[];
  missing?: { ticket: string; issue: number }[];
  left: { issue: number; field: string; github: unknown }[];
  github_only: { issue: number; relation: string; other: number; reason: string }[];
  outside: { issue: number; urls: string[] }[];
}

/** A linked ticket's `sync` in `GET /v1/tickets/:key` (§13.3). */
export interface TicketSyncView {
  issue: { number: number; url: string } | null;
  last_synced: string | null;
  conflicts: InboxConflict[];
  outside: string[];
  github_only: { relation: string; issue: number }[];
  left: { field: string; github: unknown }[];
  pending: string[];
  held: boolean;
  local_comments: number;
}

/** What an action or a refusal says, in a line of its own. */
export interface SyncMessage {
  text: string;
  error: boolean;
}

/** The question before an action: `keep` changes nothing, `act` acts. */
export interface SyncQuestion {
  text: string;
  keep: string;
  act: string;
}

export function syncPath(project: string, action?: "link" | "unlink" | "now"): string {
  const path = `/v1/projects/${encodeURIComponent(project)}/sync`;
  return action === undefined ? path : `${path}/${action}`;
}

export function resolvePath(ticket: string): string {
  return `/v1/tickets/${encodeURIComponent(ticket)}/sync/resolve`;
}

export function acceptPath(ticket: string): string {
  return `/v1/tickets/${encodeURIComponent(ticket)}/accept`;
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const issues = (numbers: readonly number[]) => numbers.map((n) => `#${n}`).join(", ");

// ── A project's status ───────────────────────────────────────────────────────

/**
 * How often a view asks for the status while it shows it: the change feed
 * doesn't tell of a sync's start, progress and end.
 */
export function syncPollMs(sync: SyncStatusView | null): number {
  return sync?.state === "linking" || sync?.state === "syncing" ? 3000 : 30_000;
}

/** A fact of the status: its name, its text, and whether it says something is wrong. */
export interface SyncFact {
  label: string;
  text: string;
  /** Where the text links to. */
  url?: string;
  problem?: boolean;
}

function stateText(sync: SyncStatusView): string {
  const until = sync.retry_at === undefined ? "" : shortTime(sync.retry_at);
  switch (sync.state) {
    case "off":
      return "Not linked";
    case "linking":
      return sync.error === undefined
        ? "Linking: the first import and export are under way"
        : `Linking failed${until === "" ? "" : `; tried again at ${until}`}`;
    case "idle":
      return "In sync";
    case "syncing":
      return "Syncing…";
    case "waiting":
      return `Waits for GitHub's rate limit${until === "" ? "" : ` until ${until}`}`;
    case "failing":
      return `Failing${until === "" ? "" : `; tried again at ${until}`}`;
    default:
      return sync.state;
  }
}

/** A linked project's status as the Issue sync section lists it (§3.1, Settings view). */
export function syncFacts(sync: SyncStatusView): SyncFact[] {
  if (!sync.linked || sync.settings === null) return [];
  const { repo } = sync.settings;
  const failed = sync.error !== undefined || sync.state === "failing";
  const facts: SyncFact[] = [
    { label: "Repository", text: repo, url: `https://github.com/${repo}/issues` },
    { label: "Status", text: stateText(sync), problem: failed },
  ];
  if (sync.error !== undefined) {
    facts.push({ label: "Last error", text: sync.error, problem: true });
  }
  if (sync.progress !== null && sync.state === "linking") {
    const { imported, exported, total } = sync.progress;
    facts.push({
      label: "Progress",
      text: `${imported + exported} of ${total} (${imported} imported, ${exported} exported)`,
    });
  }
  facts.push(
    { label: "Last poll", text: sync.last_poll === null ? "none yet" : shortTime(sync.last_poll) },
    ...(sync.next_poll === null ? [] : [{ label: "Next poll", text: shortTime(sync.next_poll) }]),
    { label: "Linked tickets", text: String(sync.tickets) },
    {
      label: "Conflicts",
      text:
        sync.conflicts === 0
          ? "none"
          : `${count(sync.conflicts, "field waits", "fields wait")} for your choice, in the inbox and on the tickets`,
      problem: sync.conflicts > 0,
    },
  );
  return facts;
}

/** What a linked project's sync can't do until the person fixes it, a line each. */
export function syncProblems(sync: SyncStatusView): string[] {
  return [
    ...sync.refused.map((r) => `Issues ${issues(r.issues)} match nothing: ${r.reason}`),
    ...(sync.invalid
      ? [
          `${count(sync.invalid, "ticket waits: its file is", "tickets wait: their files are")} invalid`,
        ]
      : []),
    ...(sync.missing ?? []).map(
      (m) =>
        `${m.ticket} is linked to #${m.issue}, which the repository doesn't list (deleted or transferred?)`,
    ),
  ];
}

export function syncNowDone(project: string): SyncMessage {
  return { text: `Syncing ${project} now.`, error: false };
}

export function unlinkQuestion(project: string, repo: string): SyncQuestion {
  return {
    text: `Unlink ${project} from ${repo}? Its tickets and their issues stay as they are, but no longer follow each other.`,
    keep: "Keep it linked",
    act: "Unlink",
  };
}

export function unlinkDone(project: string): SyncMessage {
  return {
    text: `Unlinked ${project}: its tickets and their issues stay as they are.`,
    error: false,
  };
}

/** @param failed What didn't happen, such as `Not unlinked`. */
export function syncFailed(failed: string, error: unknown): SyncMessage {
  return { text: `${failed}: ${messageOf(error)}`, error: true };
}

// ── Linking ──────────────────────────────────────────────────────────────────

export const LINK_FIELDS = Object.freeze([
  "repo",
  "direction",
  "status",
  "project",
  "people",
  "import",
  "into",
  "comments",
  "export_closed",
] as const);
export type LinkField = (typeof LINK_FIELDS)[number];
export type LinkText = Partial<Record<LinkField, string>>;

export interface LinkFieldInfo {
  label: string;
  hint: string;
  /** What it can be, the default first; a text without them. */
  choices?: readonly { value: string; name: string }[];
}

export const LINK_FIELD_INFO: Readonly<Record<LinkField, LinkFieldInfo>> = Object.freeze({
  repo: { label: "Repository", hint: "example/dash; empty for the project's own on GitHub" },
  direction: {
    label: "Direction",
    hint: "",
    choices: [
      { value: "two_way", name: "both ways" },
      { value: "export", name: "only from the board to GitHub" },
    ],
  },
  status: {
    label: "State on GitHub",
    hint: "",
    choices: [
      { value: "label", name: "a status: label" },
      { value: "project", name: "a field of a GitHub project" },
      { value: "none", name: "only open or closed" },
    ],
  },
  project: { label: "GitHub project", hint: "https://github.com/orgs/example/projects/3" },
  people: {
    label: "People",
    hint: "logins, comma-separated; empty for the repository's owner, if that is a person",
  },
  import: {
    label: "Import",
    hint: "",
    choices: [
      { value: "open", name: "open issues" },
      { value: "all", name: "all issues" },
      { value: "none", name: "no issues" },
    ],
  },
  into: { label: "Import into", hint: "a todo state's id; empty for triage" },
  comments: {
    label: "Comments",
    hint: "",
    choices: [
      { value: "true", name: "sync them" },
      { value: "false", name: "leave them out" },
    ],
  },
  export_closed: {
    label: "Closed tickets",
    hint: "",
    choices: [
      { value: "false", name: "don't export them" },
      { value: "true", name: "export them too" },
    ],
  },
});

/** What a field shows: the person's text, else its default. */
export function linkText(text: LinkText, field: LinkField): string {
  return text[field] ?? LINK_FIELD_INFO[field].choices?.[0]?.value ?? "";
}

/** The fields the form shows: the project's address only when the state goes there. */
export function linkFields(text: LinkText): LinkField[] {
  return LINK_FIELDS.filter(
    (field) => field !== "project" || linkText(text, "status") === "project",
  );
}

/** What the form sends, without what stays at its default. */
export function linkBody(text: LinkText): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const field of linkFields(text)) {
    const value = linkText(text, field).trim();
    if (value === "" || value === LINK_FIELD_INFO[field].choices?.[0]?.value) continue;
    if (field === "people") {
      body.people = value.split(/[\s,]+/).filter((login) => login !== "");
    } else if (field === "comments" || field === "export_closed") body[field] = value === "true";
    else body[field] = value;
  }
  return body;
}

/** Whether anything was filled in, so leaving the form asks first. */
export function linkFormDirty(text: LinkText): boolean {
  return Object.keys(linkBody(text)).length > 0;
}

/** A dry run's answer and what it was asked with: it says nothing about another link. */
export interface LinkCheck {
  asked: string;
  would: LinkWouldView;
}

export function linkCheck(text: LinkText, would: LinkWouldView): LinkCheck {
  return { asked: JSON.stringify(linkBody(text)), would };
}

/** Whether Link can be offered: the dry run was of what the form says now. */
export function linkChecked(text: LinkText, check: LinkCheck | null): check is LinkCheck {
  return check !== null && check.asked === JSON.stringify(linkBody(text));
}

/** What a link would do, a line each, as `board sync link --dry-run` prints it. */
export function wouldLines(would: LinkWouldView): string[] {
  const lines = [
    `Would import ${would.import} issue(s), export ${would.export} ticket(s) and match ${would.match}.`,
  ];
  for (const r of would.refused) {
    lines.push(`Issues ${issues(r.issues)} would match nothing: ${r.reason}`);
  }
  for (const m of would.missing ?? []) {
    lines.push(
      `${m.ticket} is linked to #${m.issue}, which the repository doesn't list (deleted or transferred?): it would be neither matched nor exported`,
    );
  }
  if (would.left.length > 0) {
    lines.push("Left on GitHub (the board doesn't take them):");
    for (const l of would.left) lines.push(`  #${l.issue} ${l.field}: ${JSON.stringify(l.github)}`);
  }
  if (would.github_only.length > 0) {
    lines.push("Relationships left alone on GitHub:");
    for (const g of would.github_only) {
      lines.push(`  #${g.issue} ${g.relation} #${g.other}: ${g.reason}`);
    }
  }
  for (const o of would.outside) {
    lines.push(`  #${o.issue} relates to other repositories: ${o.urls.join(", ")}`);
  }
  return lines;
}

/** A link as it is sent, and the form it was made of. */
export interface LinkRequest {
  asked: string;
  body: Record<string, unknown> & { confirm: string[] };
}

export function linkRequest(text: LinkText): LinkRequest {
  const body = linkBody(text);
  return { asked: JSON.stringify(body), body: { ...body, confirm: [] } };
}

/**
 * What linking asks the person to confirm (§12.5). The answer sends
 * `request` as it is, never the form again: that may say something else by then.
 */
export interface LinkConfirmation {
  request: LinkRequest;
  question: SyncQuestion;
}

const isTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

/**
 * The question a refused `request` asks, or `null` when it was refused for
 * something else. A repository and people left to the engine are confirmed as
 * it names them: the project's own repository may be another one by then.
 */
export function linkConfirmation(error: unknown, request: LinkRequest): LinkConfirmation | null {
  const { settings, repo, people } = detailsOf(error);
  if (codeOf(error) !== "confirmation_required" || !isTexts(settings)) return null;
  const why = confirmationWhy(error);
  return {
    request: {
      asked: request.asked,
      body: {
        ...request.body,
        ...(typeof repo === "string" && { repo }),
        ...(isTexts(people) && { people }),
        confirm: [...new Set([...request.body.confirm, ...settings])],
      },
    },
    question: {
      text: `${why[0]?.toUpperCase() ?? ""}${why.slice(1)}. Link it?`,
      keep: "Don't link",
      act: "Link",
    },
  };
}

/** The question while the form still says what it was asked about, else `null`. */
export function linkAsking(
  text: LinkText,
  asking: LinkConfirmation | null,
): LinkConfirmation | null {
  return asking?.request.asked === JSON.stringify(linkBody(text)) ? asking : null;
}

/** What a `confirmation_required` says to confirm, without how the API takes the answer. */
export function confirmationWhy(error: unknown): string {
  return messageOf(error).replace(/\. Send .*$/s, "");
}

export function linkDone(project: string, sync: SyncStatusView): SyncMessage {
  const repo = sync.settings?.repo ?? "GitHub";
  return {
    text: `Linking ${project} to ${repo}: the first import and export are under way.`,
    error: false,
  };
}

/** Why the dry run or the link was refused, by field. */
export function linkProblems(error: unknown, failed: string): FormProblems {
  if (codeOf(error) === "sync_repo_taken") {
    return {
      message: `${failed}: ${LINK_FIELD_INFO.repo.label} has a problem`,
      fields: new Map([["repo", [messageOf(error)]]]),
    };
  }
  return formProblems(error, failed, (path) => {
    const field = path.replace(/^sync\./, "").split(".")[0] as LinkField;
    return LINK_FIELDS.includes(field) ? { field, label: LINK_FIELD_INFO[field].label } : null;
  });
}

// ── A waiting conflict (§14.5) ───────────────────────────────────────────────

export const TAKES = ["board", "github"] as const;
export type Take = (typeof TAKES)[number];

export const TAKE_LABELS: Readonly<Record<Take, string>> = Object.freeze({
  board: "Keep board's",
  github: "Take GitHub's",
});

const CONFLICT_NAMES: Readonly<Record<string, string>> = Object.freeze({
  title: "Title",
  body: "Body",
  type: "Type",
  status: "Status",
  priority: "Priority",
  risk: "Risk",
  parent: "Parent",
});

/** What stands in the diff's margin. */
const DIFF_MARKS: Readonly<Record<DiffLine["kind"], string>> = Object.freeze({
  same: " ",
  board: "−",
  github: "+",
  gap: "…",
});

/** Which side a mark in a body's diff stands for. */
export const DIFF_LEGEND = "− the board's lines, + GitHub's";

/** A waiting field with both sides' values. */
export interface ConflictView {
  field: string;
  label: string;
  board: string;
  github: string;
  /** For the body, how the two differ; `null` for the other fields. */
  diff: (DiffLine & { mark: string })[] | null;
}

/** By the answer's own object: a mod draws the same answer many times. */
const drawn = new WeakMap<InboxConflict, ConflictView>();

export function conflictViews(conflicts: readonly InboxConflict[] | undefined): ConflictView[] {
  return (conflicts ?? []).map((conflict) => {
    const known = drawn.get(conflict);
    if (known !== undefined) return known;
    const { field, board, github } = conflict;
    const view: ConflictView = {
      field,
      label: CONFLICT_NAMES[field] ?? field,
      board: valueText(field, board),
      github: valueText(field, github),
      diff:
        field === "body"
          ? diffLines(String(board ?? ""), String(github ?? "")).map((line) => ({
              ...line,
              mark: DIFF_MARKS[line.kind],
            }))
          : null,
    };
    drawn.set(conflict, view);
    return view;
  });
}

/** A field's value on either side: GitHub's parent is an issue's number. */
function valueText(field: string, value: unknown): string {
  if (Array.isArray(value)) {
    return value.length === 0 ? "none" : value.map((v) => valueText(field, v)).join(", ");
  }
  if (value === null || value === undefined || value === "") return "none";
  if (field === "parent" && typeof value === "number") return `#${value}`;
  if (field === "status" && typeof value === "string") {
    return value.replace(/^closed:(.*)$/, (_, why) => `closed (${why.replaceAll("_", " ")})`);
  }
  return String(value);
}

export function resolveDone(ticket: string, field: string, take: Take): SyncMessage {
  return {
    text:
      take === "board"
        ? `${ticket}: its ${field} on GitHub is now the board's.`
        : `${ticket}: its ${field} is now GitHub's.`,
    error: false,
  };
}

export function resolveFailed(ticket: string, field: string, error: unknown): SyncMessage {
  const waits = codeOf(error) === "no_conflict" ? "no longer waits" : "still waits";
  return { text: `${ticket}'s ${field} ${waits}: ${messageOf(error)}`, error: true };
}

// ── Accept (§14.7) ───────────────────────────────────────────────────────────

export const ACCEPT_LABEL = "Accept";

/** Whether an inbox item offers Accept (§3.1): its ticket's `triage` item, while the ticket waits for it. */
export function offersAccept(item: { kind: InboxKind; awaits_acceptance?: boolean }): boolean {
  return item.kind === "triage" && item.awaits_acceptance === true;
}

/** What stands beside Accept. */
export const ACCEPT_NOTE =
  "Someone outside the sync's people wrote it on GitHub. No agent runs it or reads its body until you accept it; read it first.";

export function acceptDone(ticket: string): SyncMessage {
  return { text: `Accepted ${ticket}: agents may read it and work on it.`, error: false };
}

export function acceptFailed(ticket: string, error: unknown): SyncMessage {
  return { text: `Couldn't accept ${ticket}: ${messageOf(error)}`, error: true };
}

// ── The ticket's Issue line (§3.1 Details) ───────────────────────────────────

export interface IssueLineView {
  issue: { number: number; url: string; label: string } | null;
  /** When it was last synced, or why there is no issue. */
  summary: string;
  conflicts: ConflictView[];
  /** What isn't the same on GitHub, a line each. */
  notes: string[];
  /** The issues of other repositories it relates to. */
  outside: { url: string; label: string }[];
  /** Whether it waits for the person's Accept (§14.7). */
  accept: boolean;
}

interface DetailLike {
  project?: string;
  ticket: {
    key: string;
    from_outside?: unknown;
    labels?: readonly string[] | undefined;
    external?: ExternalRef | null | undefined;
  };
  sync?: TicketSyncView | undefined;
}

/**
 * The Issue line of `GET /v1/tickets/:key`: `null` where there is nothing to
 * say, in a project that isn't linked. A ticket that waits for the person's
 * Accept has one even there: unlinking its project doesn't accept it.
 */
export function issueLine(detail: DetailLike): IssueLineView | null {
  const { ticket, sync } = detail;
  const accept = awaitsAcceptance(ticket);
  if (sync === undefined) {
    if (!accept) return null;
    const from = ticket.external;
    const issue =
      from == null
        ? null
        : { number: from.number, url: `https://github.com/${from.repo}/issues/${from.number}` };
    return {
      issue: issue && { ...issue, label: `#${issue.number}` },
      summary: "its project isn't linked to GitHub's issues any more",
      conflicts: [],
      notes: [],
      outside: [],
      accept,
    };
  }
  return {
    issue: sync.issue && { ...sync.issue, label: `#${sync.issue.number}` },
    summary: summaryOf(detail, sync),
    conflicts: conflictViews(sync.conflicts),
    notes: [
      ...sync.pending.map(
        (field) =>
          `${field === "parent" ? "Its parent isn't" : "Some of its dependencies aren't"} on GitHub yet: the other ticket has no issue`,
      ),
      ...sync.github_only.map(
        (g) => `Only on GitHub: ${RELATIONS[g.relation] ?? g.relation} #${g.issue}`,
      ),
      ...sync.left.map(
        (l) => `GitHub has another ${l.field}, left there: ${valueText(l.field, l.github)}`,
      ),
      ...(sync.local_comments > 0
        ? [`${count(sync.local_comments, "comment stays", "comments stay")} on the board`]
        : []),
    ],
    outside: sync.outside.map((url) => ({ url, label: outsideLabel(url) })),
    accept,
  };
}

const RELATIONS: Readonly<Record<string, string>> = { parent: "parent", blocked_by: "blocked by" };

function summaryOf({ project, ticket }: DetailLike, sync: TicketSyncView): string {
  if (sync.issue !== null) {
    return sync.last_synced === null ? "not synced yet" : `synced ${shortTime(sync.last_synced)}`;
  }
  if (sync.held) return "becomes an issue once accepted";
  return `no issue: the next sync makes one, unless the ticket is closed or lost its issue; then \`board sync now ${project ?? "<project>"} --export ${ticket.key}\` does`;
}

/** `example/other#4` for an issue's address, else the address. */
function outsideLabel(url: string): string {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+)$/.exec(url);
  return match ? `${match[1]}#${match[2]}` : url;
}

/** The line under a linked ticket's labels naming those that stay on the board (§14.3), or `null`. */
export function localLabelsNote(detail: DetailLike): string | null {
  if (detail.sync === undefined) return null;
  const local = (detail.ticket.labels ?? []).filter((label) => !isSyncedLabel(label));
  return local.length === 0 ? null : `Only on the board, not on the issue: ${local.join(", ")}`;
}

// ── The card's issue badge (§3.1 Level 2) ────────────────────────────────────

export interface IssueBadgeView {
  text: string;
  /** Whether a field waits on a conflict. */
  conflict: boolean;
  tip: string;
  url: string;
}

export function issueBadge(
  issue: { number: number; url: string; conflict: boolean } | null | undefined,
): IssueBadgeView | null {
  if (issue == null) return null;
  return {
    text: `#${issue.number}${issue.conflict ? " ⇋" : ""}`,
    conflict: issue.conflict,
    tip: `issue #${issue.number}${issue.conflict ? ": changed on both the board and GitHub" : ""} (click to open)`,
    url: issue.url,
  };
}
