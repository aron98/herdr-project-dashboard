/**
 * Comparing a ticket, its issue and their base field by field (§14.5): what
 * changed on which side, who changed it on GitHub, and what follows. Pure:
 * the engine carries it out.
 */
import { withCommentsHeadingsEscaped } from "../discovery/index.ts";
import {
  DEFAULT_PRIORITY,
  isValidParentType,
  RISKS,
  type Risk,
  TICKET_TYPES,
  type TicketType,
  type Workflow,
} from "../model/index.ts";
import { type SyncedField, ticketTypeOfIssueType } from "./mapping.ts";

// ── Values ───────────────────────────────────────────────────────────────────

/** A field's value as an issue gives it to a ticket: not every one is valid (§14.3). */
export type FieldReading<T> = { ok: true; value: T } | { ok: false; reason: string };

/** The ticket type an issue's `type` values name; `null` for an untyped issue. */
export function readType(values: readonly string[]): FieldReading<TicketType | null> {
  const issueType = values.find((v) => !v.startsWith("type:"));
  const named = ticketTypeOfIssueType(issueType);
  if (named) return { ok: true, value: named };
  const labels = values.filter((v) => v.startsWith("type:"));
  if (labels.length === 0) return { ok: true, value: null };
  if (labels.length > 1) return { ok: false, reason: `two labels for one field: ${list(labels)}` };
  const type = (labels[0] as string).slice("type:".length);
  return (TICKET_TYPES as readonly string[]).includes(type)
    ? { ok: true, value: type as TicketType }
    : { ok: false, reason: `${type} isn't a ticket type` };
}

export function readPriority(values: readonly string[]): FieldReading<number> {
  if (values.length === 0) return { ok: true, value: DEFAULT_PRIORITY };
  if (values.length > 1) return { ok: false, reason: `two labels for one field: ${list(values)}` };
  const text = (values[0] as string).slice("priority:".length);
  return /^[1-4]$/.test(text)
    ? { ok: true, value: Number(text) }
    : { ok: false, reason: `${values[0]} isn't a priority (1 to 4)` };
}

export function readRisk(values: readonly string[]): FieldReading<Risk | null> {
  if (values.length === 0) return { ok: true, value: null };
  if (values.length > 1) return { ok: false, reason: `two labels for one field: ${list(values)}` };
  const text = (values[0] as string).slice("risk:".length);
  return (RISKS as readonly string[]).includes(text)
    ? { ok: true, value: text as Risk }
    : { ok: false, reason: `${values[0]} isn't a risk (${RISKS.join(", ")})` };
}

/** A body as both sides count it (§14.3): line ends, `## Comments` headings and the end aside. */
export function comparableBody(body: string): string {
  return withCommentsHeadingsEscaped(body.replace(/\r\n?/g, "\n")).replace(/\s+$/, "");
}

/** Whether two values of a field say the same (§14.3): `priority:3` is no label, for example. */
export function sameField(field: SyncedField, a: unknown, b: unknown): boolean {
  return comparable(field, a) === comparable(field, b);
}

function comparable(field: SyncedField, value: unknown): string {
  if (field === "title") return String(value).trim();
  if (field === "body") return comparableBody(String(value));
  const values = value as readonly string[];
  const read =
    field === "type"
      ? readType(values)
      : field === "priority"
        ? readPriority(values)
        : field === "risk"
          ? readRisk(values)
          : undefined;
  if (read?.ok) return `=${read.value}`;
  return JSON.stringify([...values].sort());
}

// ── The state from GitHub (§14.3) ────────────────────────────────────────────

const isOpenState = (value: string) => value === "open" || value.startsWith("closed:");

/** `status` values' open or closed state, and the state they name. */
export function splitStatus(values: readonly string[]): { state: string; named: string[] } {
  return {
    state: values.find(isOpenState) ?? "open",
    named: values.filter((v) => !isOpenState(v)),
  };
}

/** The workflow's state a label `status:<id>` or an option `project:<name>` names. */
function namedState(value: string, workflow: Pick<Workflow, "states">) {
  if (value.startsWith("status:")) {
    return workflow.states.find((s) => s.id === value.slice("status:".length));
  }
  const name = value.slice("project:".length).toLowerCase();
  return workflow.states.find((s) => s.name.toLowerCase() === name);
}

/**
 * The state a change of an issue's state on GitHub takes its ticket to
 * (§14.3). Closing goes to the first `done` or `cancelled` state, by its
 * reason, or to the one of that category a label or option set with it
 * names; reopening to the state named, unless that is a closed one, else to
 * the first `todo` state; a changed label or option alone to its state.
 */
export function statusFromIssue(
  was: readonly string[],
  now: readonly string[],
  workflow: Pick<Workflow, "states">,
): FieldReading<string> {
  const before = splitStatus(was);
  const after = splitStatus(now);
  const only =
    after.named.length === 1 ? namedState(after.named[0] as string, workflow) : undefined;
  if (before.state !== after.state) {
    if (after.state === "open") {
      const closed = only?.category === "done" || only?.category === "cancelled";
      const to = only && !closed ? only : workflow.states.find((s) => s.category === "todo");
      return to
        ? { ok: true, value: to.id }
        : { ok: false, reason: "the workflow has no todo state" };
    }
    const category = after.state === "closed:not_planned" ? "cancelled" : "done";
    const changed = JSON.stringify(before.named) !== JSON.stringify(after.named);
    const to =
      changed && only?.category === category
        ? only
        : workflow.states.find((s) => s.category === category);
    return to
      ? { ok: true, value: to.id }
      : { ok: false, reason: `the workflow has no ${category} state` };
  }
  if (after.named.length === 0) return { ok: false, reason: "it names no state any more" };
  if (after.named.length > 1) {
    return { ok: false, reason: `two labels for one field: ${list(after.named)}` };
  }
  return only
    ? { ok: true, value: only.id }
    : { ok: false, reason: `${after.named[0]} isn't a state of the workflow` };
}

// ── Who changed it (§14.5) ───────────────────────────────────────────────────

/** Who made a change on GitHub: the board's App, a login in `people`, or anyone else. */
export type ChangedBy =
  | { who: "board" }
  | { who: "person"; login: string }
  | { who: "other"; login: string | null };

/**
 * Who a change made of several events is by: anyone else's as soon as one
 * of its actors is (or isn't known), the board's when all are the App.
 */
export function changedBy(
  actors: readonly (string | null | undefined)[],
  isApp: (login: string | null) => boolean,
  isPerson: (login: string | null) => boolean,
): ChangedBy {
  if (actors.length === 0) return { who: "other", login: null };
  let person: string | undefined;
  for (const actor of actors) {
    const login = actor ?? null;
    if (isApp(login)) continue;
    if (!isPerson(login)) return { who: "other", login };
    person = login as string;
  }
  return person === undefined ? { who: "board" } : { who: "person", login: person };
}

// ── What follows (§14.5) ─────────────────────────────────────────────────────

export interface FieldChange {
  /** The board's value differs from its side of the base. */
  board: boolean;
  /** The issue's value differs from its side of the base. */
  github: boolean;
  /** Both sides have the same value now. */
  same: boolean;
  /** Who changed the issue's value, when `github`. */
  by: ChangedBy;
  /** It waits as a conflict. */
  waiting: boolean;
  /** The person's choice for a waiting field. */
  choice?: "board" | "github" | undefined;
  /** `[sync] direction = "export"`: GitHub's side never counts as changed. */
  exportOnly: boolean;
}

/**
 * What a sync does with a field:
 * - `none`: nothing (unchanged, left on GitHub, or still waiting);
 * - `agree`: both sides are the same: the base moves;
 * - `push`: the board's value goes to the issue;
 * - `take`: the issue's value goes to the ticket;
 * - `restore`: the issue gets its side of the base back;
 * - `conflict`: it waits for the person.
 * `refused` says that someone else's change is put back by it: with `take`,
 * the ticket takes the value put back, the one the person was shown.
 */
export interface FieldDecision {
  action: "none" | "agree" | "push" | "take" | "restore" | "conflict";
  refused: boolean;
}

export function decideField(change: FieldChange): FieldDecision {
  const { board, github, same, by, waiting, choice, exportOnly } = change;
  const as = (action: FieldDecision["action"], refused = false) => ({ action, refused });
  if (same) return as("agree");
  if (exportOnly) return board || waiting ? as("push") : github ? as("restore") : as("none");
  const refused = github && by.who === "other";
  if (waiting) {
    if (choice === "board") return as("push", refused);
    // Someone else's value isn't the one the person chose: the earlier one is.
    if (choice === "github") return as("take", refused);
    return refused ? as("restore", true) : as("none");
  }
  if (refused) return as(board ? "push" : "restore", true);
  // The board's own write that its base missed (a stop in between).
  if (github && by.who === "board") return as("push");
  if (github) return as(board ? "conflict" : "take");
  return as(board ? "push" : "none");
}

/** A set's changes on both sides (§14.5): they never conflict. */
export interface SetMerge<T> {
  /** Added and removed on GitHub by the person: the ticket takes them. */
  add: T[];
  remove: T[];
  /** What the issue's set is to be. */
  issue: T[];
  /** The issue's side with the person's changes alone: neither the board's nor those put back. */
  agreed: T[];
  /** Changes by anyone else, put back. */
  refused: { item: T; added: boolean; login: string | null }[];
}

export function mergeSet<T>(input: {
  /** The board's side of the base, and now. */
  boardWas: readonly T[];
  board: readonly T[];
  /** The issue's side of the base, and now. */
  githubWas: readonly T[];
  github: readonly T[];
  by: (item: T, added: boolean) => ChangedBy;
  /** Why the board can't take an item added on GitHub. */
  invalid?: (item: T) => boolean;
  exportOnly: boolean;
}): SetMerge<T> {
  const { boardWas, board, githubWas, github } = input;
  const result: SetMerge<T> = { add: [], remove: [], issue: [], agreed: [], refused: [] };
  const issue = new Set(githubWas);
  for (const item of github) {
    if (githubWas.includes(item)) continue;
    const by = input.exportOnly ? { who: "board" as const } : input.by(item, true);
    if (by.who === "person" && !input.invalid?.(item)) {
      issue.add(item);
      if (!board.includes(item)) result.add.push(item);
    } else if (by.who !== "board") {
      result.refused.push({ item, added: true, login: by.login });
    }
  }
  for (const item of githubWas) {
    if (github.includes(item)) continue;
    const by = input.exportOnly ? { who: "board" as const } : input.by(item, false);
    if (by.who === "person") {
      issue.delete(item);
      if (board.includes(item)) result.remove.push(item);
    } else if (by.who === "other") {
      result.refused.push({ item, added: false, login: by.login });
    }
  }
  result.agreed = [...issue];
  for (const item of board) if (!boardWas.includes(item)) issue.add(item);
  for (const item of boardWas) if (!board.includes(item)) issue.delete(item);
  result.issue = [...issue];
  return result;
}

// ── Types of untyped parents (§14.3) ─────────────────────────────────────────

/** A ticket as {@link typesForLink} reads it. */
export interface TypedTicket {
  key: string;
  type: TicketType;
  parent: string | null;
  /** Its issue has no type of its own: the board works it out. */
  untyped: boolean;
}

/** The lowest type that can be the parent of tickets of these types; none for an epic. */
export function lowestParentType(children: readonly TicketType[]): TicketType | undefined {
  if (children.includes("epic")) return undefined;
  if (children.includes("story")) return "epic";
  return children.length > 0 ? "story" : "task";
}

/**
 * The types that change when `child` becomes a sub-issue of `parent` later
 * on (§14.3): untyped parents take the lowest type that holds their
 * sub-issues, going up as long as every ticket stays valid. A reason
 * instead when the board can't hold the relationship. The changes are listed
 * from the top down, so each ticket is valid as they are made in order.
 */
export function typesForLink(
  tickets: ReadonlyMap<string, TypedTicket>,
  child: string,
  parent: string,
): { ok: true; types: [string, TicketType][] } | { ok: false; reason: string } {
  const types: [string, TicketType][] = [];
  let lower = child;
  let lowerType = tickets.get(child)?.type as TicketType;
  let at: string | null = parent;
  const seen = new Set([child]);
  while (at !== null) {
    const holder = tickets.get(at);
    if (!holder) return { ok: false, reason: `${at} isn't a ticket` };
    if (seen.has(at)) return { ok: false, reason: "it would make a cycle of parents" };
    seen.add(at);
    if (isValidParentType(lowerType, holder.type)) break;
    const cannot = `${article(lowerType)} can't be a sub-issue of ${article(holder.type)}`;
    if (!holder.untyped) return { ok: false, reason: cannot };
    const children = [...tickets.values()]
      .filter((t) => t.parent === at && t.key !== lower)
      .map((t) => t.type);
    const type = lowestParentType([...children, lowerType]);
    if (!type) return { ok: false, reason: cannot };
    types.unshift([at, type]);
    lower = at;
    lowerType = type;
    at = holder.parent;
  }
  return { ok: true, types };
}

function article(type: TicketType): string {
  return `${type === "epic" ? "an" : "a"} ${type}`;
}

function list(values: readonly string[]): string {
  return values.join(", ");
}
