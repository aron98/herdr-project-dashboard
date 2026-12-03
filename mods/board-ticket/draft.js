// @ts-check
/**
 * The draft view without the app (spec §9.1): a planning run's breakdown as
 * a tree with a checkbox per proposed ticket, whose titles, bodies and
 * dependencies the person edits before Accept (`POST /v1/drafts/:id/accept`
 * with the edited `tickets`) or Discard (`DELETE /v1/drafts/:id`).
 * `draft-panel.js` draws it. It imports only the contract, so it runs under
 * `bun test`.
 */

/** @typedef {import("./lib/contract.js").Draft} Draft */
/** @typedef {import("./lib/contract.js").DraftTicket} DraftTicket */

/**
 * A line of the tree: a proposed ticket, how deep it sits and its parent's
 * ref (null at the top).
 *
 * @typedef {{ ref: string; depth: number; parent: string | null; ticket: DraftTicket }} DraftRow
 */

/**
 * The draft's id from props (`{ "draft": "2026-11-29-pulse" }`), or null.
 *
 * @param {unknown} props
 * @returns {string | null}
 */
export function draftFromProps(props) {
  const id = /** @type {{ draft?: unknown } | null | undefined} */ (props)?.draft;
  return typeof id === "string" && id !== "" ? id : null;
}

/** @param {string} id */
export function draftPath(id) {
  return `/v1/drafts/${encodeURIComponent(id)}`;
}

/** @param {string} id */
export function acceptPath(id) {
  return `${draftPath(id)}/accept`;
}

// ── The tree ─────────────────────────────────────────────────────────────────

/**
 * Every ticket of the tree, parents before their children, as the view
 * lists them.
 *
 * @param {readonly DraftTicket[]} tickets
 * @returns {DraftRow[]}
 */
export function draftRows(tickets) {
  /** @type {DraftRow[]} */
  const rows = [];
  /**
   * @param {readonly DraftTicket[]} list
   * @param {number} depth
   * @param {string | null} parent
   */
  const walk = (list, depth, parent) => {
    for (const ticket of list) {
      rows.push({ ref: ticket.ref, depth, parent, ticket });
      walk(ticket.children ?? [], depth + 1, ticket.ref);
    }
  };
  walk(tickets, 0, null);
  return rows;
}

/**
 * Whether Accept creates the ticket (`checked` defaults to true, §9.1).
 *
 * @param {DraftTicket} ticket
 */
export function isChecked(ticket) {
  return ticket.checked !== false;
}

/**
 * How many tickets Accept creates, of how many.
 *
 * @param {readonly DraftTicket[]} tickets
 * @returns {{ checked: number; total: number }}
 */
export function checkedCount(tickets) {
  const rows = draftRows(tickets);
  return { checked: rows.filter((r) => isChecked(r.ticket)).length, total: rows.length };
}

/**
 * The tree with one ticket changed; the others are kept as they are.
 *
 * @param {readonly DraftTicket[]} tickets
 * @param {string} ref
 * @param {(ticket: DraftTicket) => DraftTicket} change
 * @returns {DraftTicket[]}
 */
export function updateTicket(tickets, ref, change) {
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
 *
 * @param {readonly DraftTicket[]} tickets
 * @param {string} ref
 */
export function toggleChecked(tickets, ref) {
  return updateTicket(tickets, ref, (t) => ({ ...t, checked: !isChecked(t) }));
}

/**
 * Checks or unchecks every ticket.
 *
 * @param {readonly DraftTicket[]} tickets
 * @param {boolean} checked
 * @returns {DraftTicket[]}
 */
export function setAllChecked(tickets, checked) {
  return tickets.map((t) => ({
    ...t,
    checked,
    ...(t.children !== undefined && { children: setAllChecked(t.children, checked) }),
  }));
}

/** The text fields of a proposed ticket the view edits. */
export const DRAFT_FIELDS = Object.freeze(/** @type {const} */ (["title", "depends_on", "body"]));

/** @typedef {(typeof DRAFT_FIELDS)[number]} DraftField */

/**
 * A field as its input shows it: dependencies as `ref-a ref-b DASH-3`.
 *
 * @param {DraftTicket} ticket
 * @param {DraftField} field
 */
export function draftFieldText(ticket, field) {
  if (field === "depends_on") return (ticket.depends_on ?? []).join(" ");
  return ticket[field];
}

/**
 * Refs and keys from what was typed: separated by spaces or commas, each
 * once, in order.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function parseRefs(text) {
  return [...new Set(text.split(/[\s,]+/).filter((s) => s !== ""))];
}

/**
 * The tree with one field of one ticket set from what was typed. A title is
 * kept as typed (the engine refuses a blank one); dependencies are parsed
 * with {@link parseRefs}, and an empty list drops the field.
 *
 * @param {readonly DraftTicket[]} tickets
 * @param {string} ref
 * @param {DraftField} field
 * @param {string} text
 */
export function setDraftField(tickets, ref, field, text) {
  return updateTicket(tickets, ref, (t) => {
    if (field !== "depends_on") return { ...t, [field]: text };
    const refs = parseRefs(text);
    const { depends_on: _old, ...rest } = t;
    return refs.length === 0 ? rest : { ...rest, depends_on: refs };
  });
}

/**
 * Whether the person changed the draft: Accept then sends the edited tree,
 * and leaving asks first.
 *
 * @param {readonly DraftTicket[]} stored
 * @param {readonly DraftTicket[]} edited
 */
export function draftEdited(stored, edited) {
  return canonical(stored) !== canonical(edited);
}

/**
 * The tree as JSON with `checked: true` left out (it is the default), so a
 * box checked and unchecked again reads as unchanged.
 *
 * @param {readonly DraftTicket[]} tickets
 */
function canonical(tickets) {
  /** @param {readonly DraftTicket[]} list @returns {unknown[]} */
  const strip = (list) =>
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
 *
 * @param {readonly DraftTicket[]} tickets
 * @param {DraftTicket} ticket
 * @returns {string[]}
 */
export function dependencyNames(tickets, ticket) {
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
 *
 * @param {readonly DraftTicket[]} stored
 * @param {readonly DraftTicket[]} edited
 * @returns {{ tickets: DraftTicket[] } | undefined}
 */
export function acceptBody(stored, edited) {
  return draftEdited(stored, edited) ? { tickets: [...edited] } : undefined;
}

/**
 * The line after an accept: `Created DASH-12, DASH-13 and DASH-14 in todo`.
 *
 * @param {{ tickets?: { key: string; status?: string }[] } | null | undefined} answer
 */
export function acceptedText(answer) {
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
 * @param {readonly DraftTicket[]} tickets The tree that was sent.
 * @param {string} field
 * @returns {{ ref: string; rest: string } | null}
 */
export function problemTicket(tickets, field) {
  const parts = field.split(".");
  if (parts[0] === "tickets") {
    // `tickets` alone (such as "no ticket is checked") names no ticket, even
    // when a ticket's ref is literally `tickets`.
    if (!/^\d+$/.test(parts[1] ?? "")) return null;
    /** @type {readonly DraftTicket[] | undefined} */
    let list = tickets;
    /** @type {DraftTicket | undefined} */
    let found;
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

/**
 * The engine's problems with an accept (400 `invalid_draft`), by the
 * ticket they concern, and the line the footer shows.
 *
 * @param {unknown} error A `BoardApiError` (or anything thrown).
 * @param {readonly DraftTicket[]} tickets The tree that was sent.
 * @returns {{ byRef: Map<string, string[]>; other: string[]; message: string }}
 */
export function draftProblems(error, tickets) {
  const e = /** @type {{ message?: unknown; details?: { problems?: unknown } } | null} */ (error);
  /** @type {Map<string, string[]>} */
  const byRef = new Map();
  /** @type {string[]} */
  const other = [];
  const problems = Array.isArray(e?.details?.problems) ? e.details.problems : [];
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

/**
 * Whether a failed load means the draft is gone (accepted or discarded
 * elsewhere): the engine answers 404.
 *
 * @param {unknown} error
 */
export function draftGone(error) {
  const status = /** @type {{ status?: unknown } | null} */ (error)?.status;
  return status === 404;
}

/**
 * What the view shows of its draft resource: `gone` once a load answers 404
 * (accepted or discarded elsewhere), even though the resource keeps the
 * draft it loaded before; `ready` with the stored draft; else `failed` or
 * `loading`.
 *
 * @param {{ data?: { draft: Draft } | undefined; error?: unknown }} resource
 * @param {string} id The draft the view is for.
 * @returns {{ kind: "gone" } | { kind: "ready"; draft: Draft } | { kind: "failed"; message: string } | { kind: "loading" }}
 */
export function draftViewState(resource, id) {
  const error = resource.error ?? null;
  if (error !== null && draftGone(error)) return { kind: "gone" };
  const draft = resource.data?.draft;
  if (draft !== undefined && draft.id === id) return { kind: "ready", draft };
  if (error !== null) {
    const message = /** @type {{ message?: unknown }} */ (error).message;
    return { kind: "failed", message: typeof message === "string" ? message : String(error) };
  }
  return { kind: "loading" };
}

/**
 * Which changes make the view reload the draft: the draft's own.
 *
 * @param {string} id
 * @returns {(change: import("./lib/contract.js").Change) => boolean}
 */
export function draftViewAffects(id) {
  return (change) => change.kind === "draft" && change.id === id;
}
