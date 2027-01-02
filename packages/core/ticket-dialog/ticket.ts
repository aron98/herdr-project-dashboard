/**
 * The ticket dialog's rules (spec §3.1 Ticket dialog), shared by the ticket
 * mod and the web board's Ticket page (§3.4): its tabs, the editable fields
 * as the form shows them, the change (`PATCH /v1/tickets/:key`) an edit
 * makes, the validation problems the engine answers with, the dependency
 * graph, the review rounds and decisions, the runs and the history lines.
 *
 * What only the Herdr app needs (props, app commands, Esc, the change feed's
 * filter) stays in `mods/board-ticket/ticket.js`.
 */
import type {
  Decision,
  DecisionKind,
  Finding,
  ListedReview,
  Review,
  Severity,
} from "../model/review.ts";
import type { ListedRun, Run, RunKind, RunState } from "../model/run.ts";
import type { Ticket } from "../model/ticket.ts";
import {
  AGENT_POLICIES,
  DEFAULT_PRIORITY,
  RISKS,
  SEVERITIES,
  TICKET_TYPES,
} from "../model/values.ts";

/** The dialog's tabs, in order (§3.1). */
export const TABS = Object.freeze([
  "details",
  "dependencies",
  "review",
  "runs",
  "history",
] as const);

export type TabId = (typeof TABS)[number];

export const TAB_NAMES: Readonly<Record<TabId, string>> = Object.freeze({
  details: "Details",
  dependencies: "Dependencies",
  review: "Review",
  runs: "Runs",
  history: "History",
});

export function ticketPath(key: string): string {
  return `/v1/tickets/${encodeURIComponent(key)}`;
}

export function historyPath(key: string): string {
  return `${ticketPath(key)}/history`;
}

// ── The form ─────────────────────────────────────────────────────────────────

/** Fields edited as text. */
export const TEXT_FIELDS = Object.freeze([
  "title",
  "parent",
  "labels",
  "depends_on",
  "not_before",
  "due",
  "body",
] as const);

/** Fields edited by picking one of a few values. */
export const CHOICE_FIELDS = Object.freeze(["type", "priority", "risk", "agent"] as const);

export type ChoiceField = (typeof CHOICE_FIELDS)[number];
/**
 * `permissions` is edited set by set, and its text is the change, not the
 * list: `+mail -push` (`changeSet`). So a set an agent asks for while the
 * form is open is never dropped by a save that didn't mean it.
 */
export type Field = (typeof TEXT_FIELDS)[number] | ChoiceField | "permissions";

/**
 * The values a choice field offers; `""` is "not set" (the workflow or the
 * default decides).
 */
export const CHOICES: Readonly<Record<ChoiceField, readonly string[]>> = Object.freeze({
  type: TICKET_TYPES,
  priority: ["1", "2", "3", "4"],
  risk: ["", ...RISKS],
  agent: ["", ...AGENT_POLICIES],
});

/** How a choice reads on its chip. */
export function choiceLabel(field: Field, value: string): string {
  if (value !== "") return value;
  if (field === "agent") return "workflow";
  return "unset";
}

/** The fields' labels, also used to name a problem's field. */
export const FIELD_NAMES: Readonly<Record<Field, string>> = Object.freeze({
  title: "Title",
  type: "Type",
  parent: "Parent",
  labels: "Labels",
  depends_on: "Depends on",
  priority: "Priority",
  risk: "Risk",
  agent: "Agent policy",
  not_before: "Not before",
  due: "Due",
  permissions: "Permission sets",
  body: "Description",
});

/**
 * A field of the ticket as the form shows it: lists joined with `, `, the
 * priority as its number (the default when unset), nothing as `""`.
 */
export function fieldText(ticket: Ticket, field: Field): string {
  switch (field) {
    case "labels":
    case "depends_on":
      return (ticket[field] ?? []).join(", ");
    case "priority":
      return String(ticket.priority ?? DEFAULT_PRIORITY);
    case "permissions":
      return "";
    default: {
      const value = ticket[field];
      return value === undefined || value === null ? "" : String(value);
    }
  }
}

/**
 * The value a field's text stands for in a change: a list for `labels`
 * (split at commas) and `depends_on` (at commas or spaces), a number for
 * `priority`, `null` for an empty optional field (which clears it). The
 * title and type are sent as they are, so the engine says what is wrong.
 */
export function fieldValue(field: Field, text: string): unknown {
  switch (field) {
    case "title":
    case "type":
      return text.trim();
    case "body":
      return text;
    case "labels": {
      const list = text
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== "");
      return list.length === 0 ? null : list;
    }
    case "depends_on": {
      const list = text.split(/[\s,]+/).filter((s) => s !== "");
      return list.length === 0 ? null : list;
    }
    case "priority": {
      const n = Number(text);
      return text.trim() === "" ? null : Number.isFinite(n) ? n : text;
    }
    default:
      return text.trim() === "" ? null : text.trim();
  }
}

// ── The ticket's permission sets (§7.12) ─────────────────────────────────────

/** The sets a `permissions` edit adds and removes. */
export function setsChange(text: string): { add: string[]; remove: string[] } {
  const parts = text.split(/\s+/).filter((part) => /^[+-]./.test(part));
  const of = (sign: string) =>
    parts.filter((part) => part.startsWith(sign)).map((part) => part.slice(1));
  return { add: of("+"), remove: of("-") };
}

/**
 * The `permissions` edit after the person wants `set` asked for, or not.
 *
 * @param asked Whether the ticket asks for it as it is saved.
 */
export function changeSet(text: string, set: string, want: boolean, asked: boolean): string {
  const others = text.split(/\s+/).filter((part) => part !== "" && part.slice(1) !== set);
  return [...others, ...(want === asked ? [] : [`${want ? "+" : "-"}${set}`])].join(" ");
}

/** The change as `PATCH /v1/tickets/:key` takes it, without what the ticket already has. */
function setsPatch(ticket: Ticket, text: string): Record<string, unknown> {
  const asked = (ticket.permissions ?? []).map((p) => (typeof p === "string" ? p : p.set));
  const change = setsChange(text);
  const add = change.add.filter((set) => !asked.includes(set));
  const remove = change.remove.filter((set) => asked.includes(set));
  return {
    ...(add.length > 0 && { permissions_add: add }),
    ...(remove.length > 0 && { permissions_remove: remove }),
  };
}

/** The form's field a key of a change is about. */
function patchField(key: string): string {
  return key === "permissions_add" || key === "permissions_remove" ? "permissions" : key;
}

/** The form's text, by field. */
export type Edits = Partial<Record<Field, string>>;

/**
 * The change the form's edits make to `ticket`: each edited field whose
 * value differs from the ticket's, as `PATCH /v1/tickets/:key` takes it
 * (§13.3). Empty when nothing changed.
 *
 * @param ticket The ticket as last loaded.
 * @param edits The form's text, by field.
 */
export function buildPatch(ticket: Ticket, edits: Edits): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [name, text] of Object.entries(edits)) {
    if (text === undefined) continue;
    const field = name as Field;
    if (field === "permissions") {
      Object.assign(patch, setsPatch(ticket, text));
      continue;
    }
    const value = fieldValue(field, text);
    const current = fieldValue(field, fieldText(ticket, field));
    if (JSON.stringify(value) !== JSON.stringify(current)) patch[field] = value;
  }
  return patch;
}

/**
 * Whether `text` in a field changes the ticket: compared as the change it
 * would send (`buildPatch`), so `a,b` for the labels `[a, b]` is no change.
 */
export function changesField(ticket: Ticket, field: Field, text: string): boolean {
  return Object.keys(buildPatch(ticket, { [field]: text })).length > 0;
}

/**
 * The edits still different from `ticket`: after a reload, an edit that now
 * matches (someone else made the same change, or it was saved) is dropped.
 */
export function pendingEdits(ticket: Ticket, edits: Edits): Edits {
  const changed = new Set(Object.keys(buildPatch(ticket, edits)).map(patchField));
  const left: Edits = {};
  for (const [field, text] of Object.entries(edits)) {
    if (changed.has(field)) left[field as Field] = text;
  }
  return left;
}

/**
 * The edits left after a save went through: the ones typed while it was in
 * flight (a field not sent, or changed since it was sent). What was sent is
 * now the ticket's, so it is dropped.
 *
 * @param sent The edits the save sent.
 * @param current The edits now.
 */
export function editsAfterSave(sent: Edits, current: Edits): Edits {
  const left: Edits = {};
  for (const [field, text] of Object.entries(current)) {
    if (sent[field as Field] !== text) left[field as Field] = text;
  }
  return left;
}

/** An error's `message` and `details.problems`, as a `BoardApiError` has them. */
type ApiErrorLike = { message?: unknown; details?: { problems?: unknown } } | null | undefined;

/** One of the engine's problems (§13.3): a message, and the field it concerns. */
type ProblemLike = { message?: unknown; field?: unknown } | null | undefined;

/** The engine's problems with a request, from a `BoardApiError` (or anything thrown). */
function problemsOf(error: unknown): ProblemLike[] {
  const problems = (error as ApiErrorLike)?.details?.problems;
  return Array.isArray(problems) ? problems : [];
}

/** What an error says: its `message`, else what it reads as. */
function messageOf(error: unknown): string {
  const message = (error as ApiErrorLike)?.message;
  if (typeof message === "string" && message !== "") return message;
  return error instanceof Error ? error.message : String(error);
}

/** Why a save failed, for the dialog (`saveProblems`). */
export interface SaveProblems {
  message: string;
  fields: Map<string, string[]>;
  other: boolean;
}

/**
 * Why a save failed, for the dialog: the problems of an `invalid_ticket`
 * (§13.3) by field, and a line for the whole form (the error's message, or
 * the problems of fields the form doesn't show).
 *
 * The engine names a problem with one entry of a list by its path
 * (`depends_on.0`, `labels.1`): it goes under the list's field, naming the
 * entry by its text when the change sent says what it was.
 *
 * @param error A `BoardApiError` (or anything thrown).
 * @param sent The change the save sent (`buildPatch`).
 */
export function saveProblems(error: unknown, sent: Record<string, unknown> = {}): SaveProblems {
  const fields = new Map<string, string[]>();
  const other: string[] = [];
  for (const p of problemsOf(error)) {
    const message = typeof p?.message === "string" ? p.message : String(p);
    const field = typeof p?.field === "string" ? p.field : null;
    const [key = "", ...rest] = field === null ? [] : field.split(".");
    const root = patchField(key);
    if (field !== null && root in FIELD_NAMES) {
      const text = rest.length === 0 ? message : `${entryName(sent[key], rest)}: ${message}`;
      fields.set(root, [...(fields.get(root) ?? []), text]);
    } else {
      other.push(field === null ? message : `${field}: ${message}`);
    }
  }
  const message =
    other.length > 0
      ? other.join("; ")
      : fields.size > 0
        ? `Not saved: ${[...fields.keys()].map((f) => FIELD_NAMES[f as Field]).join(", ")} ${fields.size === 1 ? "has a problem" : "have problems"}`
        : `Not saved: ${messageOf(error)}`;
  return { message, fields, other: other.length > 0 };
}

/**
 * Names the entry of a list a problem's path points at: `"dash-4"` (its
 * text, when the change sent the list) or `entry 1` (counted from one).
 *
 * @param list The list the change sent, if it sent it.
 * @param path The path below the field (`["0"]`).
 */
function entryName(list: unknown, path: string[]): string {
  const index = /^\d+$/.test(path[0] ?? "") ? Number(path[0]) : null;
  if (index === null) return path.join(".");
  const value: unknown = Array.isArray(list) ? list[index] : undefined;
  return typeof value === "string" ? `"${value}"` : `entry ${index + 1}`;
}

/**
 * The problems left once a field is edited again: that field's are stale,
 * since they were about the text it had.
 */
export function problemsAfterEdit(
  problems: Map<string, string[]> | null,
  field: string,
): Map<string, string[]> | null {
  if (problems === null || !problems.has(field)) return problems;
  const left = new Map(problems);
  left.delete(field);
  return left;
}

/**
 * The tab each field is edited on: `depends_on` on Dependencies, the rest
 * on Details.
 */
export const FIELD_TABS: Readonly<Record<Field, TabId>> = Object.freeze({
  title: "details",
  type: "details",
  parent: "details",
  labels: "details",
  depends_on: "dependencies",
  priority: "details",
  risk: "details",
  agent: "details",
  not_before: "details",
  due: "details",
  permissions: "details",
  body: "details",
});

/**
 * The tabs that get the unsaved marker (`•`): those holding a field with an
 * unsaved edit or with a problem from the last save.
 */
export function markedTabs(
  edits: Edits,
  problems: ReadonlyMap<string, string[]> | null,
): Set<TabId> {
  const tabs = new Set<TabId>();
  for (const field of [...Object.keys(edits), ...(problems?.keys() ?? [])]) {
    const tab: TabId | undefined = FIELD_TABS[field as Field];
    if (tab !== undefined) tabs.add(tab);
  }
  return tabs;
}

// ── Dependencies ─────────────────────────────────────────────────────────────

/** Another ticket as `GET /v1/tickets/:key` lists it. */
export interface Related {
  key: string;
  title: string | null;
  status: string | null;
  done: boolean;
}

export interface GraphNode {
  key: string;
  title: string;
  status: string;
  /** `missing`: the key names no ticket. */
  state: "done" | "open" | "missing";
}

function node(r: Related): GraphNode {
  return {
    key: r.key,
    title: r.title ?? "no such ticket",
    status: r.status ?? "",
    state: r.title === null ? "missing" : r.done ? "done" : "open",
  };
}

/** The glyph of a graph node's state. */
export const NODE_GLYPHS: Readonly<Record<GraphNode["state"], string>> = Object.freeze({
  done: "✓",
  open: "◌",
  missing: "?",
});

/**
 * The dependency graph (§3.1): what the ticket depends on (left, in
 * `depends_on` order), what depends on it (right, in key order), and how
 * many of its dependencies aren't done (a dependency is done only in a
 * `done` state; a missing one blocks too, D37).
 */
export function dependencyGraph(detail: {
  dependencies: readonly Related[];
  dependents: readonly Related[];
}): { left: GraphNode[]; right: GraphNode[]; blocking: number } {
  const left = detail.dependencies.map(node);
  return {
    left,
    right: detail.dependents.map(node),
    blocking: left.filter((n) => n.state !== "done").length,
  };
}

// ── Review ───────────────────────────────────────────────────────────────────

export function decisionPath(key: string): string {
  return `${ticketPath(key)}/decision`;
}

/**
 * The commit of a review's `base` or `head` (`<branch>@<commit>`, §5.4);
 * the text as it is without an `@`.
 */
export function commitOf(ref: string): string {
  const at = ref.lastIndexOf("@");
  return at === -1 ? ref : ref.slice(at + 1);
}

/**
 * One review round as the Review tab shows it (§3.1): verdict, risk, the
 * engine's note, the findings grouped by severity (most severe first,
 * empty groups left out), the acceptance-criteria checklist, and the diff
 * it read.
 */
export interface ReviewRound {
  round: number;
  verdict: string;
  risk: string;
  note: string;
  when: string;
  groups: { severity: Severity; findings: Finding[] }[];
  criteria: Review["criteria"];
  met: number;
  run: string;
  base: string;
  head: string;
  /** Its review on the pull request (§8.5); `null` when none was posted. */
  url: string | null;
}

/**
 * The ticket's review rounds (`reviews` of `GET /v1/tickets/:key`), the
 * latest first (§3.1).
 */
export function reviewRounds(detail: unknown): ReviewRound[] {
  const reviews = (detail as { reviews?: unknown } | null | undefined)?.reviews;
  if (!Array.isArray(reviews)) return [];
  return ([...reviews] as ListedReview[])
    .sort((a, b) => b.round - a.round)
    .map((r) => ({
      round: r.round,
      verdict: r.verdict,
      risk: r.risk,
      note: r.verdict_note ?? "",
      when: shortTime(r.submitted),
      groups: SEVERITIES.map((severity) => ({
        severity,
        findings: r.findings.filter((f) => f.severity === severity),
      })).filter((g) => g.findings.length > 0),
      criteria: r.criteria,
      met: r.criteria.filter((c) => c.met).length,
      run: r.run,
      base: commitOf(r.base),
      head: commitOf(r.head),
      url: r.url ?? null,
    }));
}

/** Where a finding is: `file:line`, `file`, or "" without a file. */
export function findingPlace(finding: Pick<Finding, "file" | "line">): string {
  if (!finding.file) return "";
  return finding.line === undefined ? finding.file : `${finding.file}:${finding.line}`;
}

/** What each decision is called on the Review tab. */
export const DECISION_NAMES: Readonly<Record<DecisionKind, string>> = Object.freeze({
  approve: "Approved",
  changes: "Changes requested",
  cancel: "Cancelled",
});

/** One of the person's decisions as the Review tab lists it. */
export interface DecisionLine {
  number: number;
  when: string;
  what: string;
  comment: string;
}

/**
 * The person's decisions (`decisions` of `GET /v1/tickets/:key`), the
 * latest first, as lines: when, what (with the round it decided on), and
 * the comment.
 */
export function decisionLines(detail: unknown): DecisionLine[] {
  const decisions = (detail as { decisions?: unknown } | null | undefined)?.decisions;
  if (!Array.isArray(decisions)) return [];
  return ([...decisions] as Decision[])
    .sort((a, b) => b.number - a.number)
    .map((d) => ({
      number: d.number,
      when: shortTime(d.at),
      what: `${DECISION_NAMES[d.decision] ?? d.decision}${d.round === null ? "" : ` after round ${d.round}`}`,
      comment: d.comment ?? "",
    }));
}

/**
 * The body of `POST /v1/tickets/:key/decision` (§13.3) for a button of the
 * Review tab, or why it can't be sent: Request changes takes a comment
 * (§8.4). The comment goes with every decision that has one.
 */
export function decisionRequest(
  decision: DecisionKind,
  comment: string,
):
  | { ok: true; body: { decision: DecisionKind; comment?: string } }
  | { ok: false; message: string } {
  const text = comment.trim();
  if (decision === "changes" && text === "") {
    return { ok: false, message: "Write what to change, then Request changes" };
  }
  return { ok: true, body: text === "" ? { decision } : { decision, comment } };
}

/**
 * The footer's line after a decision: what happened, or why the engine
 * refused (its message, which names the state and the reasons).
 *
 * Request changes leads to a rework run only when the dispatcher can start
 * one: never for a ticket set to `agent: never`, and otherwise only while the
 * ticket is in an `active` state and its node is reachable and has room
 * (§8.4, §7). So the line says the dispatcher starts one when it can, and
 * promises no more.
 *
 * @param error A `BoardApiError`, or null when it went through.
 * @param status The ticket's state afterwards.
 * @param agent The ticket's agent policy afterwards (`never` says no run starts).
 * @param warnings The answer's `warnings`: what the person should know though it went through (§8.5).
 */
export function decisionMessage(
  decision: DecisionKind,
  error: unknown,
  status = "",
  agent = "",
  warnings: readonly { message: string }[] = [],
): { text: string; error: boolean } {
  if (error === null) {
    const done = { approve: "Approved", changes: "Changes requested", cancel: "Cancelled" }[
      decision
    ];
    const text = status === "" ? done : `${done} (now ${status})`;
    if (decision !== "changes") {
      return { text: [text, ...warnings.map((w) => w.message)].join(". "), error: false };
    }
    return {
      text:
        agent === "never"
          ? `${text}. No rework run starts: the ticket is set to agent: never.`
          : `${text}. The dispatcher starts a rework run when it can.`,
      error: false,
    };
  }
  return { text: `Not done: ${messageOf(error)}`, error: true };
}

// ── History ──────────────────────────────────────────────────────────────────

/** One state change as `GET /v1/tickets/:key/history` sends it. */
export interface StatusChange {
  at: string;
  exact: boolean;
  from: string | null;
  to: string;
  by: string[];
}

/**
 * A history line: when, what happened and who did it. A time that isn't
 * exact is the first version in the new state's (§13.3): the change was
 * made at or before it, shown as `≤ time`. The first entry names the state
 * the ticket was created in only when it is exact; otherwise the ticket may
 * have moved before its first save, so it names only the state it was in.
 */
export function historyText(change: StatusChange): { when: string; what: string; who: string } {
  const what =
    change.from !== null
      ? `${change.from} → ${change.to}`
      : change.exact
        ? `created in ${change.to}`
        : `in ${change.to} when first saved`;
  const who = change.by.length === 0 ? "unknown" : change.by.join(", ");
  const time = shortTime(change.at);
  return { when: change.exact ? time : `≤ ${time}`, what, who };
}

/**
 * A date-time as `2026-12-01 14:05`, in the local time zone; the text as
 * it is when it isn't one.
 */
export function shortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// ── Runs ─────────────────────────────────────────────────────────────────────

/** A run's glyph by its state, as cards and the pulse show them (§3.1). */
export const RUN_GLYPHS: Readonly<Record<RunState, string>> = Object.freeze({
  starting: "◌",
  working: "●",
  blocked: "⛔",
  submitted: "✓",
  stopped: "✕",
  failed: "✕",
  cancelled: "⊘",
});

/** The colour of a run's state, by the name of the app's theme colour (`theme()` key). */
export const RUN_COLOURS: Readonly<Record<RunState, string>> = Object.freeze({
  starting: "muted",
  working: "working",
  blocked: "blocked",
  submitted: "done",
  stopped: "blocked",
  failed: "blocked",
  cancelled: "dim",
});

/** What each kind of run is called on the Runs tab. */
const RUN_KIND_NAMES: Readonly<Record<RunKind, string>> = Object.freeze({
  implement: "implementation",
  review: "review",
  plan: "planning",
  chat: "chat",
});

/** One line of the Runs tab (`runText`). */
export interface RunLine {
  glyph: string;
  colour: string;
  what: string;
  state: string;
  when: string;
  note: string;
  /** With an account pool, the account, model and tier (§7.11); else empty. */
  account: string;
  /** Its hand-offs, and one that waits (§7.11); empty when there are none. */
  handoffs: string[];
}

/** `company · claude-opus-5-5, high effort · tier strong`; empty for a run without an account. */
function accountText(run: Run): string {
  if (run.account === undefined) return "";
  const parts = [run.account];
  if (run.model !== undefined) {
    parts.push(run.effort === undefined ? run.model : `${run.model}, ${run.effort} effort`);
  }
  if (run.tier !== undefined) parts.push(`tier ${run.tier}`);
  return parts.join(" · ");
}

/** The lines on a run's hand-offs (§7.11), a refused one (§7.12) included. `runs` are the ticket's, to name the other's account. */
function handoffTexts(run: ListedRun, runs: readonly Run[]): string[] {
  const other = (id: string) => {
    const account = runs.find((r) => r.id === id)?.account;
    return account === undefined ? `run ${id}` : `${account} (run ${id})`;
  };
  const lines: string[] = [];
  if (run.handed_off_from !== undefined) {
    lines.push(`handed off from ${other(run.handed_off_from)}`);
  }
  if (run.handed_off_to !== undefined) lines.push(`handed off to ${other(run.handed_off_to)}`);
  if (run.handoff_wait !== undefined) {
    const { until, reason } = run.handoff_wait;
    lines.push(
      until === null
        ? `waiting for its hand-off to start${reason === undefined ? "" : `: ${reason}`}`
        : `waiting for an account until ${shortTime(until)}`,
    );
  }
  if (run.handoff_refused !== undefined) {
    lines.push(`its hand-off was refused: ${run.handoff_refused}`);
  }
  return lines;
}

/**
 * One line of the Runs tab (§3.1): profile, node, state, start and end
 * time, what the run said or why it failed, and with an account pool its
 * account, model, tier and hand-offs.
 *
 * @param runs The ticket's runs, to name the accounts of its hand-offs.
 */
export function runText(run: ListedRun, runs: readonly Run[] = []): RunLine {
  const started = shortTime(run.started_at);
  const ended = run.ended_at === null ? "" : shortTime(run.ended_at);
  // The end on the same day shows only its time.
  const end = ended.slice(0, 10) === started.slice(0, 10) ? ended.slice(11) : ended;
  return {
    glyph: RUN_GLYPHS[run.state] ?? "•",
    colour: RUN_COLOURS[run.state] ?? "muted",
    what: `${RUN_KIND_NAMES[run.kind] ?? run.kind} · ${run.profile} on ${run.node}`,
    state: run.state,
    when: end === "" ? started : `${started} – ${end}`,
    note: run.error ?? run.summary ?? "",
    account: accountText(run),
    handoffs: handoffTexts(run, runs),
  };
}

/**
 * The Runs tab's runs, newest first (the engine lists them in the order they
 * started).
 *
 * @param answer `GET /v1/tickets/:key/runs`
 */
export function runsNewestFirst(answer: unknown): ListedRun[] {
  const runs = (answer as { runs?: unknown } | null | undefined)?.runs;
  return Array.isArray(runs) ? ([...runs].reverse() as ListedRun[]) : [];
}
