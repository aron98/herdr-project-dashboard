/**
 * The draft view's rules (spec §9.1), shared by the ticket mod's draft view
 * and the web board's Draft page (§3.4): a planning run's breakdown as a
 * tree with a checkbox per proposed ticket, whose titles, bodies and
 * dependencies the person edits, and whose permission sets they can drop,
 * before Accept (`POST /v1/drafts/:id/accept` with the edited `tickets`) or Discard (`DELETE /v1/drafts/:id`).
 *
 * What only the Herdr app needs (props, the view's resource and the change
 * feed's filter) stays in `mods/board-ticket/draft.js`.
 */
import type { DraftTicket } from "../model/draft.ts";

/**
 * A line of the tree: a proposed ticket, how deep it sits and its parent's
 * ref (null at the top).
 */
export interface DraftRow {
  ref: string;
  depth: number;
  parent: string | null;
  ticket: DraftTicket;
}

export function draftPath(id: string): string {
  return `/v1/drafts/${encodeURIComponent(id)}`;
}

export function acceptPath(id: string): string {
  return `${draftPath(id)}/accept`;
}

// ── The tree ─────────────────────────────────────────────────────────────────

/** Every ticket of the tree, parents before their children, as the view lists them. */
export function draftRows(tickets: readonly DraftTicket[]): DraftRow[] {
  const rows: DraftRow[] = [];
  const walk = (list: readonly DraftTicket[], depth: number, parent: string | null) => {
    for (const ticket of list) {
      rows.push({ ref: ticket.ref, depth, parent, ticket });
      walk(ticket.children ?? [], depth + 1, ticket.ref);
    }
  };
  walk(tickets, 0, null);
  return rows;
}

/** Whether Accept creates the ticket (`checked` defaults to true, §9.1). */
export function isChecked(ticket: DraftTicket): boolean {
  return ticket.checked !== false;
}

/** How many tickets Accept creates, of how many. */
export function checkedCount(tickets: readonly DraftTicket[]): { checked: number; total: number } {
  const rows = draftRows(tickets);
  return { checked: rows.filter((r) => isChecked(r.ticket)).length, total: rows.length };
}

/** The tree with one ticket changed; the others are kept as they are. */
export function updateTicket(
  tickets: readonly DraftTicket[],
  ref: string,
  change: (ticket: DraftTicket) => DraftTicket,
): DraftTicket[] {
  return tickets.map((ticket) => {
    const updated = ticket.ref === ref ? change(ticket) : ticket;
    if (updated.children === undefined) return updated;
    return { ...updated, children: updateTicket(updated.children, ref, change) };
  });
}

/**
 * Checks or unchecks one ticket. Its children keep their own boxes: a
 * checked child of an unchecked parent goes under the nearest checked
 * ancestor on Accept (§9.1).
 */
export function toggleChecked(tickets: readonly DraftTicket[], ref: string): DraftTicket[] {
  return updateTicket(tickets, ref, (t) => ({ ...t, checked: !isChecked(t) }));
}

/** Checks or unchecks every ticket. */
export function setAllChecked(tickets: readonly DraftTicket[], checked: boolean): DraftTicket[] {
  return tickets.map((t) => ({
    ...t,
    checked,
    ...(t.children !== undefined && { children: setAllChecked(t.children, checked) }),
  }));
}

/** The text fields of a proposed ticket the view edits. */
export const DRAFT_FIELDS = Object.freeze(["title", "depends_on", "body"] as const);

export type DraftField = (typeof DRAFT_FIELDS)[number];

/** A field as its input shows it: dependencies as `ref-a ref-b DASH-3`. */
export function draftFieldText(ticket: DraftTicket, field: DraftField): string {
  if (field === "depends_on") return (ticket.depends_on ?? []).join(" ");
  return ticket[field];
}

/**
 * Refs and keys from what was typed: separated by spaces or commas, each
 * once, in order.
 */
export function parseRefs(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter((s) => s !== ""))];
}

/**
 * The tree with one field of one ticket set from what was typed. A title is
 * kept as typed (the engine refuses a blank one); dependencies are parsed
 * with {@link parseRefs}, and an empty list drops the field.
 */
export function setDraftField(
  tickets: readonly DraftTicket[],
  ref: string,
  field: DraftField,
  text: string,
): DraftTicket[] {
  return updateTicket(tickets, ref, (t) => {
    if (field === "title") return { ...t, title: text };
    if (field === "body") return { ...t, body: text };
    const refs = parseRefs(text);
    const { depends_on: _old, ...rest } = t;
    return refs.length === 0 ? rest : { ...rest, depends_on: refs };
  });
}

/** The tree without a permission set one of its tickets asks for (§7.12). */
export function dropDraftSet(
  tickets: readonly DraftTicket[],
  ref: string,
  set: string,
): DraftTicket[] {
  return updateTicket(tickets, ref, (t) => {
    const { permissions = [], ...rest } = t;
    const left = permissions.filter((p) => p.set !== set);
    return left.length === 0 ? rest : { ...rest, permissions: left };
  });
}

/**
 * Whether the person changed the draft: Accept then sends the edited tree,
 * and leaving asks first.
 */
export function draftEdited(
  stored: readonly DraftTicket[],
  edited: readonly DraftTicket[],
): boolean {
  return canonical(stored) !== canonical(edited);
}

/**
 * The tree as JSON with `checked: true` left out (it is the default), so a
 * box checked and unchecked again reads as unchanged.
 */
function canonical(tickets: readonly DraftTicket[]): string {
  const strip = (list: readonly DraftTicket[]): unknown[] =>
    list.map(({ checked, children, ...rest }) => ({
      ...rest,
      ...(checked === false && { checked }),
      ...(children !== undefined && { children: strip(children) }),
    }));
  return JSON.stringify(strip(tickets));
}

/**
 * What a ticket depends on, as the tree shows it: a ref of the draft by its
 * title (`→ Pulse row`), a key as it is (`→ DASH-3`), and an unknown ref
 * marked.
 */
export function dependencyNames(tickets: readonly DraftTicket[], ticket: DraftTicket): string[] {
  const byRef = new Map(draftRows(tickets).map((r) => [r.ref, r.ticket]));
  return (ticket.depends_on ?? []).map((dep) => {
    const other = byRef.get(dep);
    if (other !== undefined) return isChecked(other) ? other.title : `${other.title} (unchecked)`;
    return /^[A-Z][A-Z0-9]*-\d+$/.test(dep) ? dep : `${dep} (unknown)`;
  });
}

// ── Accept and its problems ──────────────────────────────────────────────────

/**
 * What Accept sends: the edited tree when the person changed it, else
 * nothing (the engine uses the stored one).
 */
export function acceptBody(
  stored: readonly DraftTicket[],
  edited: readonly DraftTicket[],
): { tickets: DraftTicket[] } | undefined {
  return draftEdited(stored, edited) ? { tickets: [...edited] } : undefined;
}

/** The line after an accept: `Created DASH-12, DASH-13 and DASH-14 in todo`. */
export function acceptedText(
  answer: { tickets?: { key: string; status?: string }[] } | null | undefined,
): string {
  const tickets = answer?.tickets ?? [];
  if (tickets.length === 0) return "Accepted";
  const keys = tickets.map((t) => t.key);
  const list = keys.length === 1 ? keys[0] : `${keys.slice(0, -1).join(", ")} and ${keys.at(-1)}`;
  const status = tickets[0]?.status;
  return `Created ${list}${status ? ` in ${status}` : ""}`;
}

/**
 * The ref a problem's `field` names: `<ref>.depends_on` (the engine's own
 * checks) or `tickets.0.children.1.title` (the schema's path into the sent
 * tree). Null when it names no ticket.
 *
 * @param tickets The tree that was sent.
 */
export function problemTicket(
  tickets: readonly DraftTicket[],
  field: string,
): { ref: string; rest: string } | null {
  const parts = field.split(".");
  if (parts[0] === "tickets") {
    // `tickets` alone (such as "no ticket is checked") names no ticket, even
    // when a ticket's ref is literally `tickets`.
    if (!/^\d+$/.test(parts[1] ?? "")) return null;
    let list: readonly DraftTicket[] | undefined = tickets;
    let found: DraftTicket | undefined;
    let i = 1;
    while (list !== undefined && /^\d+$/.test(parts[i] ?? "")) {
      found = list[Number(parts[i])];
      if (found === undefined) return null;
      i++;
      if (parts[i] !== "children") break;
      list = found.children;
      i++;
    }
    return found === undefined ? null : { ref: found.ref, rest: parts.slice(i).join(".") };
  }
  const rows = draftRows(tickets);
  const [ref = "", ...rest] = parts;
  return rows.some((r) => r.ref === ref) ? { ref, rest: rest.join(".") } : null;
}

/** The engine's problems with an accept, by ticket (`draftProblems`). */
export interface DraftProblems {
  byRef: Map<string, string[]>;
  other: string[];
  message: string;
}

/**
 * The engine's problems with an accept (400 `invalid_draft`), by the
 * ticket they concern, and the line the footer shows.
 *
 * @param error A `BoardApiError` (or anything thrown).
 * @param tickets The tree that was sent.
 */
export function draftProblems(error: unknown, tickets: readonly DraftTicket[]): DraftProblems {
  const e = error as { message?: unknown; details?: { problems?: unknown } } | null | undefined;
  const byRef = new Map<string, string[]>();
  const other: string[] = [];
  const problems: ({ message?: unknown; field?: unknown } | null | undefined)[] = Array.isArray(
    e?.details?.problems,
  )
    ? e.details.problems
    : [];
  for (const p of problems) {
    const message = typeof p?.message === "string" ? p.message : String(p);
    const field = typeof p?.field === "string" ? p.field : null;
    const at = field === null ? null : problemTicket(tickets, field);
    if (at !== null) {
      const text = at.rest === "" ? message : `${at.rest.split(".")[0]}: ${message}`;
      byRef.set(at.ref, [...(byRef.get(at.ref) ?? []), text]);
    } else {
      other.push(field === null || field === "tickets" ? message : `${field}: ${message}`);
    }
  }
  const base =
    typeof e?.message === "string" && e.message !== ""
      ? e.message
      : error instanceof Error
        ? error.message
        : String(error);
  const message =
    other.length > 0
      ? `${base}: ${other.join("; ")}`
      : byRef.size > 0
        ? `${base}: see the marked tickets`
        : base;
  return { byRef, other, message };
}
